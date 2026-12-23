import { NextRequest } from "next/server";
import { AuditDomain, FindingStatus, Prisma } from "@/generated/prisma";
import { publicFailureReason, publicReportText } from "@/lib/audit/domain-failure";
import type { AuditEngine } from "@/lib/audit/backend";
import { isAnthropicKeyEngine, isCliEngine } from "@/lib/audit/engine-helpers";
import { parseAuditPhasePlan, planLiveAuditProgress } from "@/lib/audit/live-audit-progress";
import {
  frozenOverallGrade,
  hasOverallVerdict,
  isEvaluatedResult,
  newestResultPerDomain,
  runCoverage,
} from "@/lib/audit/run-coverage";
import { isTerminalStatus } from "@/lib/audit/run-statuses";
import {
  getAuthSession,
  success,
  unauthorized,
  notFound,
  serverError,
} from "@/lib/api/helpers";
import { prisma } from "@/lib/prisma";
import { emptySeverityCount } from "@/lib/findings/grade";
import { countGradeBearingByResult } from "@/lib/findings/live-counts";
import { deriveLiveGradeFromCounts } from "@/lib/findings/live-grade";
import { computeNotionalCost } from "@/lib/usage/pricing";
import { log } from "@/lib/logger";
import { withTimeout } from "@/lib/with-timeout";
import { getPromptGenerationQueue } from "@/lib/queue/prompt-generation-queue";
import type { PromptGenerationProgress } from "@/lib/audit/prompt-generator";

type RouteContext = { params: Promise<{ id: string }> };

/** What a result whose audit did not finish never shows, also on an older row. */
const NO_RESULT_GRADE = {
  grade: null,
  gradeRefined: null,
  score: null,
  scoreRefined: null,
  cleanupEffort: null,
  refinedSeverityCounts: null,
};

type CostSummaryMode = "ledger" | "byok_notional" | "none";

interface TokenSumRow {
  costUsd: Prisma.Decimal | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
}

interface UsageCostRow {
  model: string;
  _sum: TokenSumRow;
}

interface UsageKindRow {
  kind: string;
  _sum: TokenSumRow;
  _count: {
    _all: number;
  };
}

interface UsageAggregateRow {
  _sum: TokenSumRow;
  _count: {
    _all: number;
  };
}

function decimalToNumber(value: Prisma.Decimal | number | string | null): number | null {
  if (value === null) return null;
  return Number(new Prisma.Decimal(value).toString());
}

function usageTokenTotal(row: TokenSumRow): number {
  return (
    (row.inputTokens ?? 0) +
    (row.outputTokens ?? 0) +
    (row.cacheReadTokens ?? 0) +
    (row.cacheCreationTokens ?? 0)
  );
}

function computeNotionalByokCost(rows: UsageCostRow[]): number {
  return Number(
    computeNotionalCost(
      rows.map((row) => ({
        model: row.model,
        inputTokens: row._sum.inputTokens,
        outputTokens: row._sum.outputTokens,
        cacheReadTokens: row._sum.cacheReadTokens,
        cacheCreationTokens: row._sum.cacheCreationTokens,
      }))
    ).toString()
  );
}

function buildCostBreakdown(byKindRows: UsageKindRow[], lostWork: UsageAggregateRow) {
  return {
    byKind: byKindRows.map((row) => ({
      kind: row.kind,
      costUsd: Number((row._sum.costUsd ?? new Prisma.Decimal(0)).toString()),
      tokens: usageTokenTotal(row._sum),
      calls: row._count._all,
    })),
    lostWork: {
      costUsd: Number((lostWork._sum.costUsd ?? new Prisma.Decimal(0)).toString()),
      tokens: usageTokenTotal(lostWork._sum),
      calls: lostWork._count._all,
    },
  };
}

function buildCostSummary(params: {
  engine: AuditEngine | null;
  keySource: string | null;
  estimatedCostUsd: Prisma.Decimal | number | string | null;
  estimatedCostLowUsd: Prisma.Decimal | number | string | null;
  estimatedCostHighUsd: Prisma.Decimal | number | string | null;
  estimatedTokens: number | null;
  estimateBasis: string | null;
  /** Every row of the run: a replaced result also took time and tokens. */
  results: Array<{ durationMs: number | null }>;
  /** Domains with a result. A domain with two rows counts once. */
  domainCount: number;
  usageRows: UsageCostRow[];
}) {
  const usageCost = params.usageRows.reduce(
    (sum, row) => sum.plus(row._sum.costUsd ?? new Prisma.Decimal(0)),
    new Prisma.Decimal(0)
  );
  const totalTokens = params.usageRows.reduce(
    (sum, row) => sum + usageTokenTotal(row._sum),
    0
  );
  const durationMs = params.results.reduce(
    (sum, result) => sum + (result.durationMs ?? 0),
    0
  );

  const isCodex = params.engine === "codex_cli";
  const isByokClaude =
    params.keySource === "byok" && isAnthropicKeyEngine(params.engine);

  let actualCostMode: CostSummaryMode = "ledger";
  let actualCostUsd: number | null =
    params.usageRows.length > 0 ? Number(usageCost.toString()) : null;

  if (isCodex) {
    actualCostMode = "none";
    actualCostUsd = null;
  } else if (isByokClaude) {
    actualCostMode = "byok_notional";
    actualCostUsd =
      params.usageRows.length > 0 ? computeNotionalByokCost(params.usageRows) : null;
  }

  return {
    actualCostUsd,
    actualCostMode,
    estimatedCostUsd: decimalToNumber(params.estimatedCostUsd),
    estimatedCostLowUsd: decimalToNumber(params.estimatedCostLowUsd),
    estimatedCostHighUsd: decimalToNumber(params.estimatedCostHighUsd),
    estimatedTokens: params.estimatedTokens,
    estimateBasis: params.estimateBasis,
    totalTokens,
    durationMs,
    domainCount: params.domainCount,
    engine: params.engine,
  };
}

/**
 * Per-domain prompt generation state of a PREPARING_PROMPTS run.
 * - `doneDomains`: domains whose every active prompt the generator saved after
 *   the run was created. A domain can have two active prompt versions, and the
 *   generator tailors both.
 * - `failedDomains`: domains the generator finished without saving them.
 * - `currentDomain`: the domain the generator started last, from the BullMQ
 *   job's progress.
 * The job progress is read first: the generator saves a prompt before it
 * reports a later one, so the saved-config read that follows sees every save
 * the progress implies.
 */
async function loadPromptProgress(
  run: { id: string; projectId: string; createdAt: Date },
  activePrompts: { id: string; domain: AuditDomain }[],
  activeDomains: AuditDomain[]
): Promise<{
  doneDomains: AuditDomain[];
  failedDomains: AuditDomain[];
  currentDomain: AuditDomain | null;
}> {
  const progress = await readPromptGenerationProgress(run.id);
  const savedConfigs = await prisma.projectPromptConfig.findMany({
    where: {
      projectId: run.projectId,
      updatedAt: { gte: run.createdAt },
      auditPrompt: { active: true },
    },
    select: { auditPromptId: true },
  });
  const saved = new Set(savedConfigs.map((config) => config.auditPromptId));
  const unsavedDomains = new Set(
    activePrompts.filter((prompt) => !saved.has(prompt.id)).map((prompt) => prompt.domain)
  );
  return {
    doneDomains: activeDomains.filter((domain) => !unsavedDomains.has(domain)),
    failedDomains: progress
      ? failedPromptDomains(progress, activePrompts, activeDomains, unsavedDomains)
      : [],
    currentDomain: progress?.currentDomain ?? null,
  };
}

interface PromptJobProgress {
  currentDomain: AuditDomain | null;
  /** Prompts the generator had finished when it started `currentDomain`. */
  completed: number;
  total: number;
}

/**
 * Unsaved domains that the generator has finished. The generator starts the
 * prompts in `activeDomains` order. When it starts a prompt, `completed`
 * counts the prompts it has finished. If that covers every prompt that can
 * come before the current one, every earlier domain is finished, and an
 * unsaved one failed. Otherwise an earlier prompt can still run: an API engine
 * runs several at once, and the job does not say which engine it uses. No
 * current domain with `completed === total` means the generator finished
 * every prompt. A job with another prompt count saw another prompt list, so
 * nothing is inferred from it.
 */
function failedPromptDomains(
  progress: PromptJobProgress,
  activePrompts: { id: string; domain: AuditDomain }[],
  activeDomains: AuditDomain[],
  unsavedDomains: Set<AuditDomain>
): AuditDomain[] {
  if (progress.total !== activePrompts.length) return [];
  const current = progress.currentDomain;
  const currentIndex = current === null ? activeDomains.length : activeDomains.indexOf(current);
  if (currentIndex < 0) return [];
  const earlierDomains = activeDomains.slice(0, currentIndex);
  const earlier = new Set(earlierDomains);
  const promptsBefore = activePrompts.filter((prompt) => earlier.has(prompt.domain)).length;
  // The current prompt can come after the other versions of its own domain.
  const otherCurrentVersions =
    current === null ? 0 : activePrompts.filter((prompt) => prompt.domain === current).length - 1;
  if (progress.completed < promptsBefore + otherCurrentVersions) return [];
  return earlierDomains.filter((domain) => unsavedDomains.has(domain));
}

function isAuditDomain(value: unknown): value is AuditDomain {
  return (
    typeof value === "string" &&
    (Object.values(AuditDomain) as string[]).includes(value)
  );
}

/** Bound on the Redis read for the prompt-generation progress. */
const PROMPT_PROGRESS_TIMEOUT_MS = 1_000;

/**
 * The progress of this run's prompt-generation job. The job has no fixed id
 * (enqueueForPhase lets BullMQ assign one), so it is found among the active
 * jobs by its `auditRunId`. The value only adds the in-progress and failed
 * rows: when Redis cannot answer, the page shows the done/pending rows without
 * it. The shared Redis client retries a command forever while it reconnects
 * (`maxRetriesPerRequest: null`), so this read has its own short bound.
 */
async function readPromptGenerationProgress(
  auditRunId: string
): Promise<PromptJobProgress | null> {
  try {
    const jobs = await withTimeout(
      getPromptGenerationQueue().getActive(),
      PROMPT_PROGRESS_TIMEOUT_MS
    );
    const job = jobs.find((candidate) => candidate.data?.auditRunId === auditRunId);
    const progress = job?.progress as Partial<PromptGenerationProgress> | number | undefined;
    if (typeof progress !== "object" || progress === null) return null;
    const { completed, total, currentDomain } = progress;
    if (typeof completed !== "number" || typeof total !== "number") return null;
    return {
      currentDomain: isAuditDomain(currentDomain) ? currentDomain : null,
      completed,
      total,
    };
  } catch (error) {
    log.warn("[runs/[id]] prompt-generation progress unavailable", {
      auditRunId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;

    const run = await prisma.auditRun.findFirst({
      where: {
        id,
        project: { userId: session.user.id, deletedAt: null },
        deletedAt: null,
      },
      include: {
        project: {
          select: {
            id: true,
            slug: true,
            name: true,
            repoType: true,
            repoPath: true,
            branch: true,
            // The run page's back link: the project page redirects to an
            // in-flight run until the project has a completed one.
            _count: {
              select: { auditRuns: { where: { status: "COMPLETED", deletedAt: null } } },
            },
          },
        },
        refinementRun: {
          select: {
            status: true,
            findingsInput: true,
            findingsVisible: true,
            findingsHidden: true,
          },
        },
        results: {
          where: { deletedAt: null }, // Hide soft-deleted (superseded) results
          select: {
            id: true,
            grade: true,
            gradeRefined: true,
            findingsCompleteAt: true,
            cleanupEffort: true,
            score: true,
            scoreRefined: true,
            summary: true,
            markdownRaw: true,
            markdownRefined: true,
            refinedSeverityCounts: true,
            tokensUsed: true,
            durationMs: true,
            // A single-domain re-audit replaces one result inside an older
            // run, so the domain page dates the result, not the run.
            createdAt: true,
            auditPrompt: { select: { domain: true, name: true } },
            // Count only live findings (matches the grade-bearing aggregations).
            _count: { select: { findings: { where: { deletedAt: null } } } },
          },
          orderBy: { auditPrompt: { domain: "asc" } },
        },
        staticAnalyzerRuns: {
          select: {
            id: true,
            analyzerId: true,
            analyzerVersion: true,
            status: true,
            durationMs: true,
            findingsCreated: true,
            errorMessage: true,
            summary: true,
            createdAt: true,
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });

    if (!run) return notFound("Audit run");

    const includeRaw = _request.nextUrl.searchParams.get("includeRaw") === "1";
    const isAdmin = session.user.isSuperAdmin;

    const [
      severityCounts,
      sourceCounts,
      hiddenCounts,
      usageRows,
      byKindRows,
      lostWork,
      secretsRedactedCount,
      activePrompts,
    ] = await Promise.all([
      // Severity counts use the same grade-bearing set and the same severity
      // (the reviewer's, when it changed) as the live grade, so the response
      // is internally consistent. Hidden findings have their own counter
      // (`hiddenCount`); they never contributed to the displayed severity.
      countGradeBearingByResult({ auditResultId: { in: run.results.map((result) => result.id) } }),
      // Source counts are scoped to the same grade-bearing
      // set as the live grade (visible + OPEN/RESOLVED) so the domain table's
      // findings count + LLM/Static split stay consistent with the active
      // severity columns instead of showing stale totals that include FIXED.
      prisma.finding.groupBy({
        by: ["auditResultId", "source"],
        where: {
          auditResult: { auditRunId: id },
          deletedAt: null, // Exclude soft-deleted findings from grades/counts
          visibleInReport: true,
          status: { in: [FindingStatus.OPEN, FindingStatus.RESOLVED] },
        },
        _count: { _all: true },
      }),
      prisma.finding.groupBy({
        by: ["auditResultId"],
        where: {
          auditResult: { auditRunId: id },
          deletedAt: null, // Exclude soft-deleted findings from grades/counts
          visibleInReport: false,
        },
        _count: { _all: true },
      }),
      prisma.apiUsage.groupBy({
        by: ["model"],
        where: { auditRunId: id },
        _sum: {
          costUsd: true,
          inputTokens: true,
          outputTokens: true,
          cacheReadTokens: true,
          cacheCreationTokens: true,
        },
      }),
      isAdmin
        ? prisma.apiUsage.groupBy({
            by: ["kind"],
            where: { auditRunId: id },
            _sum: {
              costUsd: true,
              inputTokens: true,
              outputTokens: true,
              cacheReadTokens: true,
              cacheCreationTokens: true,
            },
            _count: { _all: true },
            orderBy: { kind: "asc" },
          })
        : Promise.resolve([] as UsageKindRow[]),
      isAdmin
        ? prisma.apiUsage.aggregate({
            where: {
              auditRunId: id,
              metadata: { path: ["lostWork"], equals: true },
            },
            _sum: {
              costUsd: true,
              inputTokens: true,
              outputTokens: true,
              cacheReadTokens: true,
              cacheCreationTokens: true,
            },
            _count: { _all: true },
          })
        : Promise.resolve({
            _sum: {
              costUsd: null,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
            _count: { _all: 0 },
          } as UsageAggregateRow),
      // Transparency signal: how many findings had a secret redacted at
      // rest. Run-level, independent of visibility — even a hidden finding's
      // secret was destroyed before storage.
      prisma.finding.count({
        where: {
          auditResult: { auditRunId: id },
          deletedAt: null, // Exclude soft-deleted findings from grades/counts
          redactionApplied: true,
        },
      }),
      // The live active prompts: the audit domains of a run that has no plan yet.
      // The run-detail page consumes the count instead of a hardcoded 16 so progress
      // %, ETA, remaining-count and labels stay correct when the active domain count
      // differs from 16, and the list names the per-domain rows. `domain asc` is
      // the order the prompt generator works in.
      prisma.auditPrompt.findMany({
        where: { active: true },
        select: { id: true, domain: true },
        orderBy: { domain: "asc" },
      }),
    ]);
    // A domain can have two active prompt versions; the runner audits it once.
    const activeDomains = [...new Set(activePrompts.map((prompt) => prompt.domain))];
    const promptProgress =
      run.status === "PREPARING_PROMPTS"
        ? await loadPromptProgress(run, activePrompts, activeDomains)
        : null;
    // The runner writes a domain's result only when the domain finishes, so the
    // live panel reads the plan the runner wrote on the run to name the domain
    // in progress. A run without a plan names none. The header phase grid reads
    // the same plan on every status; the client gets it parsed, or null.
    const { phasePlan: storedPhasePlan, ...runFields } = run;
    const phasePlan = parseAuditPhasePlan(storedPhasePlan);
    // One result stands for each domain, so the page, the export and the grade
    // read the same rows. The cost below still counts every row.
    const results = newestResultPerDomain(run.results);
    const coverage = runCoverage(storedPhasePlan, run.results, run.status);
    const hasVerdict = hasOverallVerdict(run.status, coverage);
    // A run keeps its own domains, whatever prompts are active now. Before the
    // plan is stored, its results do not say yet how many domains it will have.
    const expectedDomainCount =
      coverage.basis === "plan" || isTerminalStatus(run.status)
        ? coverage.planned
        : activeDomains.length;
    const auditProgress =
      run.status === "RUNNING" && phasePlan
        ? planLiveAuditProgress({
            phases: phasePlan,
            currentPhase: run.currentPhase,
            serial: isCliEngine(run.engine),
            finishedDomains: run.results.map((result) => result.auditPrompt.domain),
          })
        : null;

    const resultsWithSeverity = results.map(({ findingsCompleteAt, ...result }) => {
      const domainFailed = !isEvaluatedResult({ ...result, findingsCompleteAt });
      const publicText = (text: string) => publicReportText({ ...result, findingsCompleteAt }, text);
      const sources = sourceCounts
        .filter((c) => c.auditResultId === result.id)
        .reduce(
          (acc, c) => {
            acc[c.source] = c._count._all;
            return acc;
          },
          {} as Record<string, number>
        );
      const hidden = hiddenCounts.find((c) => c.auditResultId === result.id)?._count._all ?? 0;
      return {
        ...result,
        domainFailed,
        failureReason: publicFailureReason({ ...result, findingsCompleteAt }),
        grade: isAdmin && includeRaw ? result.grade : result.gradeRefined ?? result.grade,
        score: isAdmin && includeRaw ? result.score : result.scoreRefined ?? result.score,
        // Refinement can grade a failed domain from its static findings alone.
        ...(domainFailed ? NO_RESULT_GRADE : {}),
        markdownRaw: publicText(
          isAdmin && includeRaw ? result.markdownRaw : result.markdownRefined ?? result.markdownRaw
        ),
        markdownRefined: result.markdownRefined === null ? null : publicText(result.markdownRefined),
        severityCounts: severityCounts[result.id] ?? emptySeverityCount(),
        sourceCounts: {
          LLM: sources.LLM ?? 0,
          STATIC_ANALYZER: sources.STATIC_ANALYZER ?? 0,
        },
        hiddenCount: hidden,
      };
    });

    // Live grade derived from the active set (read-time, never
    // persisted). `baselineGrade` is the frozen audit verdict, surfaced only for
    // the run-page "↑ from D at audit time" hint and compare-run. A partial run
    // has neither: older runs stored a verdict that did not cover every domain.
    // A run that did not complete has the grades of its domains only.
    const liveGrade = deriveLiveGradeFromCounts(
      results.map((result) => ({ auditResultId: result.id, evaluated: isEvaluatedResult(result) })),
      severityCounts,
      { complete: hasVerdict }
    );
    const baselineGrade = frozenOverallGrade(run, coverage);

    return success({
      ...runFields,
      isSuperAdmin: isAdmin,
      results: resultsWithSeverity,
      coverage,
      overallGrade: baselineGrade,
      overallGradeRefined: hasVerdict ? run.overallGradeRefined : null,
      overallCleanupEffort: hasVerdict ? run.overallCleanupEffort : null,
      gradingModel: run.gradingModel,
      liveGrade,
      baselineGrade,
      secretsRedactedCount,
      expectedDomainCount,
      activeDomains,
      promptProgress,
      auditProgress,
      phasePlan,
      costSummary: buildCostSummary({
        engine: run.engine,
        keySource: run.keySource,
        estimatedCostUsd: run.estimatedCostUsd,
        estimatedCostLowUsd: run.estimatedCostLowUsd,
        estimatedCostHighUsd: run.estimatedCostHighUsd,
        estimatedTokens: run.estimatedTokens,
        estimateBasis: run.estimateBasis,
        results: run.results,
        domainCount: results.length,
        usageRows,
      }),
      ...(isAdmin
        ? {
            costBreakdown: buildCostBreakdown(byKindRows, lostWork),
          }
        : {}),
    });
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]");
  }
}
