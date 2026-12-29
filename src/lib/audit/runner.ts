import { prisma } from "@/lib/prisma";
import { sendPrompt, type ClaudeResponse } from "./claude-client";
import {
  accountedFindings,
  AnswerIntegrityError,
  checkAnswerEnd,
  checkReportImport,
  diagnosticNumbers,
} from "./answer-integrity";
import { classifyAnthropicError, KeyInvalidError } from "./anthropic-key";
import { sendPromptViaSdk } from "./claude-sdk-client";
import { SdkLoopError } from "./sdk-loop";
import { resolveRunModel } from "./cli-settings";
import { sendPromptViaCli } from "./claude-cli-client";
import { sendPromptViaCodexCli } from "./codex-cli-client";
import { sendPromptViaOpenRouter } from "./openrouter-client";
import { buildContext, createContextSession, type ContextSession } from "./context-builder";
import { buildTrackedHintsByDomain } from "./already-tracked-hint";
import {
  aggregateCounts,
  ceilingGrade,
  cleanupEffort,
} from "@/lib/findings/grade";
import type { RunCoverage } from "./coverage-message";
import { DomainsFailedError, sharedFailureReason } from "./domain-failure";
import { COVERAGE_RESULT_SELECT, isEvaluatedResult, newestResultPerDomain } from "./run-coverage";
import { computeRunOverallGrade } from "./run-overall-grade";
import { parseAuditResult } from "./parser";
import { publicFailureNote, publicFailureText } from "./failure-text";
import { allowedCategoriesFor } from "./taxonomy";
import { getActiveDomains } from "./active-domains";
import { buildAuditPhasePlan, parseAuditPhasePlan } from "./live-audit-progress";
import { redactSecrets } from "./secret-redaction";
import { redactJsonDeep } from "./redact-json";
import { prepareLlmFindingRow } from "./finding-rows";
import { assignFindingFingerprints } from "./fingerprint";
import { log } from "@/lib/logger";
import { AuditDomain, Prisma } from "@/generated/prisma";
import { ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { fetchLatestForProject } from "@/lib/github/fetch-project";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { readRepoRootHeadSha } from "@/lib/repo/git-head";
import { materializeFsWorkingCopy } from "@/lib/repo/fs-working-copy";
import { isGithubRepoType } from "@/lib/schemas/project";
import { recordUsage } from "@/lib/usage/record";
import {
  assertWithinCap,
  computeEffectiveCap,
  estimateJobCost,
} from "@/lib/usage/enforce";
import { P90_TOKENS } from "@/lib/usage/pricing";
import { inlinePromptText } from "./prompt-data";
import { configuredAuditPrompt, prepareAuditPromptContent } from "./prompt-sanitizer";
import { resolveAuditBackend, type AuditEngine, type KeySource } from "./backend";
import {
  isAnthropicKeyEngine,
  isCliEngine,
  isPlatformBilledEngine,
  modelForDomain,
} from "./engine-helpers";
import { computeOpenRouterCost } from "./openrouter-pricing";
import { defaultOpenRouterModelId } from "./openrouter-models";
import { generateRunSlug } from "@/lib/slug/run-slug";
import { withSlugRetry } from "@/lib/slug/retry";
import { allocateRunNumber } from "@/lib/audit/run-number";
import { transitionRun, updateAuditRunCanonicalFields } from "./run-transitions";
import { isTerminalStatus } from "./run-statuses";
import { watchRunCancellation } from "./run-cancellation";
import { isAuditCanceledError, rethrowIfCanceled } from "./cancellation";
import { recordLostWork } from "./lost-work";
import { serializeToolCallsForStorage } from "./telemetry";

const RUNNER = { worker: "AuditRunner" } as const;
import {
  resolveClaudeKeyForRun,
  type ClaudeKeyConfig,
} from "./anthropic-key";
import {
  findingsForDomain,
  persistStaticFindingsForResult,
  renderStaticAnalyzerEvidence,
  runStaticAnalyzers,
  type StaticAnalyzerReport,
} from "./static-analyzers";
import { prepareStaticFindingRows } from "./static-analyzers/persistence";

import { detectAuditPhases } from "./phase-detector";
import {
  parseProjectConfig,
  type ProjectConfig,
} from "@/lib/schemas/project-config";

import { ensureGraphFresh } from "./graph/fresh";
import { buildGraphContext } from "./graph/context";
import { getGraphStoreDbPath } from "./graph/paths";
import { auditToolDefinitions } from "./tools/definitions";
import { validateEnv } from "@/lib/env";
import { refineAuditRun } from "./refinement";
import { isMatchableResult } from "./domain-match/history";
import { runDomainMatch } from "./domain-match/service";
import {
  startAuditRunHeartbeat,
  withAuditRunHeartbeat,
} from "./run-heartbeat";
import {
  AUDIT_DOMAIN_TIMEOUT_MS,
  AUDIT_SDK_GLOBAL_TIMEOUT_MS,
} from "@/lib/watchdog-constants";
import type { ApiUsageMetadata } from "@/lib/usage/record";
import type { AuditOnePhase } from "@/lib/audit/audit-one-phases";
import { isSupersededRun } from "@/lib/audit/run-baseline";
import { branchOfRun } from "@/lib/audit/run-branch";
import { LAST_COMPLETED_RUN_ARGS } from "@/lib/findings/live-counts";
import { getRedisConnection } from "@/lib/queue/client";
import {
  finalizeChecklistRun,
  prepareChecklistRun,
  runCompiledDomain,
} from "@/lib/checklist/run";

const STATIC_ANALYZER_CACHE_KEY_PREFIX = "audit:static-report:";
const STATIC_ANALYZER_CACHE_TTL_SECONDS = 60 * 60 * 24;
const MAX_STATIC_ANALYZER_CACHE_BYTES = 1024 * 1024;
const DOMAIN_PERSIST_TX_TIMEOUT_MS = 60_000;

function getStaticAnalyzerCacheKey(auditRunId: string): string {
  return `${STATIC_ANALYZER_CACHE_KEY_PREFIX}${auditRunId}`;
}

function canReuseRepoSha(project: { repoType: string }): boolean {
  // Filesystem projects often continue against local, uncommitted edits; HEAD
  // alone is not enough to prove the worktree is unchanged.
  return project.repoType !== "filesystem";
}

async function readCachedStaticAnalyzerReport(
  auditRunId: string,
  expectedHeadSha: string
): Promise<StaticAnalyzerReport | null> {
  const raw = await getRedisConnection().get(getStaticAnalyzerCacheKey(auditRunId));
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as {
      headSha?: string;
      report?: StaticAnalyzerReport;
    };
    return parsed.headSha === expectedHeadSha ? (parsed.report ?? null) : null;
  } catch {
    return null;
  }
}

async function writeCachedStaticAnalyzerReport(
  auditRunId: string,
  headSha: string | null,
  report: StaticAnalyzerReport
): Promise<void> {
  if (!headSha) return;

  const payload = JSON.stringify({ headSha, report });
  if (Buffer.byteLength(payload, "utf8") > MAX_STATIC_ANALYZER_CACHE_BYTES) {
    return;
  }

  await getRedisConnection().set(
    getStaticAnalyzerCacheKey(auditRunId),
    payload,
    "EX",
    STATIC_ANALYZER_CACHE_TTL_SECONDS
  );
}

// Default phases — used when no project-specific phases are stored. The 6
// groups of the 16 domains are hand-tuned by dependency order.
export const DEFAULT_AUDIT_PHASES: AuditDomain[][] = [
  [AuditDomain.ARCHITECTURE],
  [AuditDomain.SECURITY, AuditDomain.CODE_QUALITY],
  [AuditDomain.PERFORMANCE, AuditDomain.SCALABILITY, AuditDomain.ERROR_HANDLING],
  [AuditDomain.TESTING, AuditDomain.DEVOPS, AuditDomain.DEPENDENCIES],
  [
    AuditDomain.BUSINESS_RULES,
    AuditDomain.API_DOCUMENTATION,
    AuditDomain.ACCESSIBILITY,
    AuditDomain.DATA_MANAGEMENT,
  ],
  [
    AuditDomain.INTEGRATIONS,
    AuditDomain.LOGGING,
    AuditDomain.SYSTEM_GUIDE,
  ],
];

/**
 * Resolve the phases to run for a project. Prefers project-stored
 * `auditPhases` over DEFAULT_AUDIT_PHASES — unless the stored phases have zero
 * overlap with the currently ACTIVE domain set (guard: stored phases
 * that name only inactive domains would schedule zero domains, and the run
 * would "succeed" having audited nothing). In that case the stored phases are
 * ignored and the default wins, logged.
 */
export async function getProjectPhases(config: ProjectConfig): Promise<AuditDomain[][]> {
  const activeDomains = await getActiveDomains();
  const activeDomainSet = new Set<AuditDomain>(activeDomains);

  const storedPhases = config.auditPhases?.phases;
  if (!storedPhases?.length) {
    return DEFAULT_AUDIT_PHASES;
  }

  const storedDomains = storedPhases.flat();
  const hasActiveOverlap = storedDomains.some((domain) => activeDomainSet.has(domain));
  if (!hasActiveOverlap) {
    log.warn(
      "[AuditRunner] Stored auditPhases have zero overlap with the active domain set — falling back to default phases",
      {
        storedDomains,
        activeDomains,
      }
    );
    return DEFAULT_AUDIT_PHASES;
  }

  return storedPhases;
}

const AUDIT_SYSTEM_PROMPT = `You are an expert code auditor. Analyze the provided codebase for the specified domain and produce a detailed audit report.

Always write the entire report in English, regardless of the language used in the codebase or your configuration.

Follow the Output Format section in the prompt exactly.

Write only the audit report. Do not ask for permission, do not write files, and do not include process notes, tool-use commentary, or "I need approval" messages.`;

function getSdkMaxTurns(domain: AuditDomain): number {
  // Per-domain override stays a dynamic key (validated env can't model it).
  const domainValue = process.env[`AUDIT_SDK_MAX_TURNS_${domain}`];
  const globalValue = validateEnv().AUDIT_SDK_MAX_TURNS;
  const parsed = Number(domainValue ?? globalValue ?? 60);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 60;
}

interface PromptWithConfig {
  id: string;
  domain: AuditDomain;
  name: string;
  content: string;
  version: number;
  promptConfigs: Array<{
    adaptedContent: string | null;
    userContent: string | null;
  }>;
}

/**
 * A "fatal" domain failure: one that should abort the rest of the parallel
 * phase rather than let sibling LLM calls keep spending. A BYOK key rejection
 * (KeyInvalidError) or an auth / overloaded class from the SDK means every
 * other domain in the phase will fail the same way — cancel them immediately.
 * Soft failures (parse errors, transient network) are NOT fatal: siblings
 * should finish and partial results are preserved.
 */
export function isFatalDomainError(error: unknown): boolean {
  if (error instanceof KeyInvalidError) return true;
  const { kind } = classifyAnthropicError(error);
  return kind === "auth" || kind === "overloaded";
}

/**
 * Run a phase's domains in parallel with `allSettled` (a single domain throw no
 * longer strands its siblings) under one shared `AbortController`. Each task
 * receives `{ signal, abort }`: the signal is threaded into the engine call so
 * `abort()` cancels in-flight sibling requests when a fatal class is hit.
 */
export async function runDomainsInParallel<T>(
  items: T[],
  runOne: (
    item: T,
    ctx: { signal: AbortSignal; abort: () => void }
  ) => Promise<void>,
  parentSignal?: AbortSignal
): Promise<PromiseSettledResult<void>[]> {
  const controller = new AbortController();
  // A run-level cancel has to reach the in-flight domains too, not just
  // the fatal-error path. AbortSignal.any keeps both sources live: the phase
  // controller (fatal sibling error) and the run watcher (user pressed stop).
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, controller.signal])
    : controller.signal;
  const ctx = {
    signal,
    abort: () => controller.abort(),
  };
  return Promise.allSettled(items.map((item) => runOne(item, ctx)));
}

type WriteDomainFindings = (tx: Prisma.TransactionClient, auditResultId: string) => Promise<void>;

async function createDomainResult(
  tx: Prisma.TransactionClient,
  data: Prisma.AuditResultUncheckedCreateInput,
  writeFindings: WriteDomainFindings
) {
  // The rows carry the raw markdown and tool calls. Callers need the id and
  // the certification time only.
  const result = await tx.auditResult.create({ data, select: { id: true } });
  await writeFindings(tx, result.id);
  return tx.auditResult.update({
    where: { id: result.id },
    data: { findingsCompleteAt: new Date() },
    select: { id: true, findingsCompleteAt: true },
  });
}

/**
 * Keeps the previous result and its findings live until the full replacement
 * commits. The live-only unique index permits only one live result per domain,
 * so retire the previous result before creating the new one. `heldResultId` is a
 * failed result of the domain that can have another prompt: it goes with it.
 */
export async function replaceDomainResult(
  auditRunId: string,
  auditPromptId: string,
  data: Prisma.AuditResultUncheckedCreateInput,
  writeFindings: WriteDomainFindings,
  heldResultId?: string
) {
  const deletedAt = new Date();
  const replaced = {
    auditRunId,
    ...(heldResultId ? { OR: [{ auditPromptId }, { id: heldResultId }] } : { auditPromptId }),
  };
  return prisma.$transaction(async (tx) => {
    // The result first: scripts/reparse-llm-findings.ts adds findings under the lock
    // of their result, so the second query also reads what the script added.
    await tx.auditResult.updateMany({
      where: { ...replaced, deletedAt: null },
      data: { deletedAt },
    });
    await tx.finding.updateMany({
      where: { deletedAt: null, auditResult: { ...replaced, deletedAt } },
      data: { deletedAt },
    });
    return createDomainResult(tx, data, writeFindings);
  }, { timeout: DOMAIN_PERSIST_TX_TIMEOUT_MS });
}

async function runDomain(
  auditRunId: string,
  projectId: string,
  userId: string,
  projectName: string,
  repoPath: string,
  branch: string,
  prompt: PromptWithConfig,
  engine: AuditEngine,
  model: string | null | undefined,
  keyConfig: ClaudeKeyConfig,
  staticAnalyzerReport?: StaticAnalyzerReport,
  hasGraph: boolean = false,
  alreadyTrackedHint?: string,
  contextSession?: ContextSession,
  signal?: AbortSignal,
  replaceLiveResult: boolean = false,
  heldResultId?: string
): Promise<void> {
  const config = prompt.promptConfigs?.[0];
  const configured = config && configuredAuditPrompt(config, prompt.domain);
  const effectivePrompt = prepareAuditPromptContent(configured ?? prompt.content, prompt.domain);

  if (!effectivePrompt?.trim()) {
    throw new Error(`No audit prompt content for domain ${prompt.domain}`);
  }

  const staticEvidence = renderStaticAnalyzerEvidence(
    staticAnalyzerReport,
    prompt.domain
  );
  let userMessage: string;
  if (engine !== "claude_api") {
    userMessage = [
      `Domain: ${prompt.domain}`,
      `Project: ${inlinePromptText(projectName)}`,
      ``,
      `## Audit Prompt\n${effectivePrompt}`,
      ...(alreadyTrackedHint ? [``, alreadyTrackedHint] : []),
      ...(staticEvidence ? [``, staticEvidence] : []),
      ``,
      `Explore the codebase to perform your audit. You have full access to all files in the repository.`,
    ].join("\n");
  } else {
    // Reuse the run-level session so the repo walk + git checkout happen once
    // per run, not once per domain. Fallback to a fresh session keeps the
    // single-domain rescan path correct when no run session is threaded in.
    const session = contextSession ?? createContextSession();
    const context = await buildContext(repoPath, prompt.domain, branch, {
      session,
      signal,
    });
    userMessage = [
      `Domain: ${prompt.domain}`,
      `Project: ${inlinePromptText(projectName)}`,
      ``,
      `## Audit Prompt\n${effectivePrompt}`,
      ...(alreadyTrackedHint ? [``, alreadyTrackedHint] : []),
      ...(staticEvidence ? [``, staticEvidence] : []),
      `## Project Code\n${context}`,
    ].join("\n");
  }

  let sdkUserContent: string | import("@anthropic-ai/sdk/resources/messages/messages").TextBlockParam[] = userMessage;
  let sdkTools = auditToolDefinitions;
  if (engine === "claude_sdk") {
    const graphContext = hasGraph
      ? await buildGraphContext(projectId, prompt.domain)
      : null;
    if (graphContext) {
      sdkUserContent = [
        { type: "text", text: graphContext, cache_control: { type: "ephemeral" } },
        { type: "text", text: userMessage },
      ];
    } else {
      sdkTools = auditToolDefinitions
        .filter((t) => t.name !== "query_graph")
        .map((t, i, arr) =>
          i === arr.length - 1
            ? { ...t, cache_control: { type: "ephemeral" as const } }
            : t
        );
    }
  }

  // The tool loops read the code graph only when this run has one. A store
  // left on disk by an earlier index (graph skipped since, indexing off) is
  // never handed to query_graph.
  const graphDbPath = hasGraph ? getGraphStoreDbPath(projectId) : null;

  // No per-domain heartbeat here. The heartbeat wraps the whole
  // domain loop in runAudit and advances lastProgressAt as domains *complete* —
  // wrapping a single in-flight call would only prove one domain was
  // alive, which would mask a wedged run. A hung call is bounded by
  // AUDIT_DOMAIN_TIMEOUT_MS instead.
  const response: ClaudeResponse = await (engine === "claude_cli"
    ? sendPromptViaCli(AUDIT_SYSTEM_PROMPT, userMessage, repoPath, {
        model: model ?? undefined,
        timeoutMs: AUDIT_DOMAIN_TIMEOUT_MS,
        maxTurns: 300,
        ...(signal ? { signal } : {}),
      })
    : engine === "codex_cli"
      ? sendPromptViaCodexCli(AUDIT_SYSTEM_PROMPT, userMessage, repoPath, {
          model: model ?? undefined,
          timeoutMs: AUDIT_DOMAIN_TIMEOUT_MS,
          ...(signal ? { signal } : {}),
        })
    : engine === "claude_sdk"
        ? sendPromptViaSdk(AUDIT_SYSTEM_PROMPT, sdkUserContent, repoPath, {
            timeoutPerTurnMs: 300_000,
            timeoutGlobalMs: AUDIT_SDK_GLOBAL_TIMEOUT_MS,
            maxTurns: getSdkMaxTurns(prompt.domain),
            tools: sdkTools,
            graphDbPath,
            ...(signal ? { signal } : {}),
            ...(keyConfig.source === "byok"
              ? { apiKey: keyConfig.apiKey, keySource: keyConfig.source }
              : {}),
          })
        : engine === "openrouter"
          ? sendPromptViaOpenRouter(AUDIT_SYSTEM_PROMPT, userMessage, repoPath, {
              model: model ?? undefined,
              maxTurns: getSdkMaxTurns(prompt.domain),
              timeoutPerTurnMs: 300_000,
              timeoutGlobalMs: AUDIT_SDK_GLOBAL_TIMEOUT_MS,
              graphDbPath,
              ...(signal ? { signal } : {}),
            })
        : sendPrompt(AUDIT_SYSTEM_PROMPT, userMessage, {
            timeoutMs: 120_000,
            ...(signal ? { signal } : {}),
            ...(keyConfig.source === "byok"
              ? { apiKey: keyConfig.apiKey, keySource: keyConfig.source }
              : {}),
          }));

  const sdkResponse =
    engine === "claude_sdk"
      ? (response as Awaited<ReturnType<typeof sendPromptViaSdk>>)
      : null;

  // Rich telemetry fields are now populated on `response` by both the SDK and
  // the CLI engines. The plain API path leaves them undefined.
  const cacheReadInputTokens =
    sdkResponse?.cacheReadInputTokens ?? response.cacheReadInputTokens;
  const cacheCreationInputTokens =
    sdkResponse?.cacheCreationInputTokens ?? response.cacheCreationInputTokens;
  const turnCount = sdkResponse?.turnCount ?? response.turnCount;
  const exhaustedMaxTurns =
    sdkResponse?.exhaustedMaxTurns ?? response.exhaustedMaxTurns;

  // The engine call already ran, so its usage goes on the ledger whether the
  // answer is accepted and its findings write commits or not. A rejected answer
  // writes no result and a failed write rolls the result row back: in both cases
  // the call is recorded as lost work, without a result id.
  const recordDomainUsage = async (
    usageTarget: { auditResultId: string } | { metadata: ApiUsageMetadata }
  ) => {
    if (!isPlatformBilledEngine(engine) && !isCliEngine(engine)) return;
    // Cost handling per engine:
    //   - CLI engines (claude_cli, codex_cli): force 0, like every other CLI
    //     call. They run on the subscription, which bills no per-call amount.
    //     The claude_cli total_cost_usd is an API-equivalent figure; on the
    //     ledger it would count against the 30-day cap and the budget card.
    //     The tokens stay on the row.
    //   - openrouter: the cost OpenRouter reports.
    //   - claude_api/sdk: estimate from the pricing table.
    //   - BYOK on any engine: 0 (user pays their provider directly).
    const costUsdOverride =
      keyConfig.source === "byok" || isCliEngine(engine)
        ? 0
        : engine === "openrouter" && response.costUsd !== undefined
          ? response.costUsd
          : undefined;
    // The claude_cli figure stays on the row as information (metadata), never
    // in the summed costUsd column.
    const equivalent: ApiUsageMetadata | undefined =
      engine === "claude_cli" && response.costUsd !== undefined
        ? { equivalentCostUsd: response.costUsd }
        : undefined;
    // An OpenRouter answer with no OpenRouter price for its model carries the
    // conservative price; the row says so.
    const pricingFallback =
      engine === "openrouter" && keyConfig.source !== "byok" && response.pricingFallback === true;
    const rowMetadata: ApiUsageMetadata | undefined =
      equivalent || pricingFallback
        ? { ...equivalent, ...(pricingFallback ? { pricingFallback: true } : {}) }
        : undefined;
    const target =
      "metadata" in usageTarget
        ? { metadata: { ...rowMetadata, ...usageTarget.metadata } }
        : { ...usageTarget, ...(rowMetadata ? { metadata: rowMetadata } : {}) };

    await recordUsage({
      userId,
      projectId,
      auditRunId,
      ...target,
      model: response.model,
      kind: "AUDIT",
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      cacheReadTokens: cacheReadInputTokens,
      cacheCreationTokens: cacheCreationInputTokens,
      costUsdOverride,
    });
  };

  // The proofs of a complete answer (ADR-47). They run before the grade and
  // before the first write: zero findings would otherwise give grade A.
  const rejectAnswer = async (error: AnswerIntegrityError): Promise<never> => {
    await recordDomainUsage({
      metadata: { lostWork: true, reason: `integrity:${error.reason}`, domain: prompt.domain },
    });
    log.warn("[AuditRunner] Domain answer rejected", {
      auditRunId,
      domain: prompt.domain,
      engine,
      reason: error.reason,
      completion: error.completion,
      ...(error.diagnostic ? { diagnostic: diagnosticNumbers(error.diagnostic) } : {}),
    });
    throw error;
  };

  const cutAnswer = checkAnswerEnd(response.content, response.completion);
  if (cutAnswer) return rejectAnswer(cutAnswer);

  const parsed = parseAuditResult(response.content, {
    allowedCategories: allowedCategoriesFor(prompt.domain),
  });
  const { diagnostic } = parsed;
  const incompleteImport = checkReportImport(diagnostic, response.completion);
  if (incompleteImport) return rejectAnswer(incompleteImport);

  const parsedCounts = aggregateCounts(parsed.findings);
  const parsedGradeRefined = ceilingGrade(parsedCounts);

  // Redact detected secrets at the write boundary, in place, before
  // anything reaches Postgres. markdownRefined inherits this clean copy via the
  // format phase, so a single redaction here covers every read surface. The
  // summary is parsed from the pre-redaction content, so redact it too.
  const redactedMarkdown = redactSecrets(response.content).value ?? response.content;
  const redactedSummary = redactSecrets(parsed.summary).value;

  const resultData: Prisma.AuditResultUncheckedCreateInput = {
    auditRunId,
    auditPromptId: prompt.id,
    markdownRaw: redactedMarkdown,
    promptVersion: prompt.version,
    tokensUsed: response.tokensUsed,
    durationMs: response.durationMs,
    grade: null,
    score: null,
    summary: redactedSummary,
    gradeRefined: parsedGradeRefined,
    cleanupEffort: cleanupEffort(parsedCounts, "domain"),
    refinedSeverityCounts: parsedCounts,
    // Persist-only — null when the domain's output has no/unparsable
    // `## Coverage` section (parseCoverageSection already warned); omitting the
    // key here leaves the column at its default SQL NULL.
    ...(parsed.coverage
      ? { coverageJson: redactJsonDeep(parsed.coverage).value as Prisma.InputJsonValue }
      : {}),
    ...(sdkResponse
      ? { toolCallsJson: serializeToolCallsForStorage(sdkResponse.toolCalls) }
      : {}),
    ...(turnCount !== undefined ? { turnCount } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens }
      : {}),
    ...(exhaustedMaxTurns !== undefined ? { exhaustedMaxTurns } : {}),
  };

  let result: { id: string };
  let staticFindingsCreated = 0;
  try {
    // Redaction can scan large evidence strings. Keep it outside the timed
    // transaction for both a fresh result and a single-domain replacement.
    const llmRows = parsed.findings.map(prepareLlmFindingRow);
    const staticRows = prepareStaticFindingRows(
      findingsForDomain(staticAnalyzerReport, prompt.domain),
      staticAnalyzerReport
    );
    const writeFindings: WriteDomainFindings = async (tx, auditResultId) => {
      if (llmRows.length > 0) {
        // Only now do we have the result id for the fingerprints. They hash
        // the stored title and the original path, so that omitting two
        // sensitive paths does not make unrelated findings collide.
        const fingerprints = assignFindingFingerprints(
          auditResultId,
          "LLM",
          llmRows.map(({ title, findingRef }, index) => ({
            filePath: parsed.findings[index].filePath,
            title,
            findingRef,
          }))
        );
        const { count } = await tx.finding.createMany({
          data: llmRows.map((row, index) => ({
            ...row,
            auditResultId,
            fingerprint: fingerprints[index],
          })),
        });
        // A lost finding must not be certified: the throw rolls the domain back.
        if (count !== llmRows.length) {
          throw new Error(`Stored ${count} of ${llmRows.length} findings`);
        }
      }
      staticFindingsCreated = await persistStaticFindingsForResult(auditResultId, staticRows, tx);
    };

    result = replaceLiveResult
      ? await replaceDomainResult(auditRunId, prompt.id, resultData, writeFindings, heldResultId)
      : await prisma.$transaction(
          (tx) => createDomainResult(tx, resultData, writeFindings),
          { timeout: DOMAIN_PERSIST_TX_TIMEOUT_MS }
        );
  } catch (error) {
    // recordUsage never throws, so the persist error is the one that propagates.
    await recordDomainUsage({
      metadata: { lostWork: true, reason: "persist_failed", domain: prompt.domain },
    });
    throw error;
  }

  // A total that differs from the import never fails a domain alone: the model
  // can count wrong. The log keeps the two numbers.
  if (diagnostic.declaredTotal !== null && diagnostic.declaredTotal !== accountedFindings(diagnostic)) {
    log.warn("[AuditRunner] Report total differs from the import", {
      auditRunId,
      domain: prompt.domain,
      ...diagnosticNumbers(diagnostic),
    });
  }

  await recordDomainUsage({ auditResultId: result.id });

  log.info("[AuditRunner] Domain completed", {
    auditRunId,
    domain: prompt.domain,
    grade: parsed.grade,
    findingsCount: parsed.findings.length,
    staticFindingsCreated,
    tokensUsed: response.tokensUsed,
    durationMs: response.durationMs,
  });
}

export async function revertExpiredAcceptedRisks(
  projectId: string,
  auditRunId: string
): Promise<void> {
  const now = new Date();

  const expiredRisks = await prisma.acceptedRisk.findMany({
    where: { projectId, deletedAt: null, expiresAt: { lt: now } },
    select: { id: true },
    take: 100,
  });

  if (expiredRisks.length === 0) return;

  const expiredIds = expiredRisks.map((r) => r.id);

  const updated = await prisma.finding.updateMany({
    where: {
      acceptedRiskId: { in: expiredIds },
      status: "ACCEPTED_RISK",
      deletedAt: null,
      auditResult: { deletedAt: null },
    },
    data: { status: "OPEN", acceptedRiskId: null, markMovedFromId: null },
  });

  log.info("[AuditRunner] Reverted expired accepted risks", {
    auditRunId,
    projectId,
    expiredCount: expiredRisks.length,
    findingsReverted: updated.count,
  });
}

export async function runAudit(
  auditRunId: string,
  options?: { continueRun?: boolean; signal?: AbortSignal }
): Promise<void> {
  const continueRun = options?.continueRun ?? false;
  // The audit worker passes the signal of the watcher it keeps for the whole
  // job; the run does not watch itself twice. Without a signal the run watches
  // itself from the start, so a cancel during phase detection stops it too.
  if (options?.signal) {
    return runAuditWithSignal(auditRunId, continueRun, options.signal);
  }
  const watcher = await watchRunCancellation(auditRunId);
  try {
    return await runAuditWithSignal(auditRunId, continueRun, watcher.signal);
  } finally {
    watcher.stop();
  }
}

async function runAuditWithSignal(
  auditRunId: string,
  continueRun: boolean,
  signal: AbortSignal
): Promise<void> {
  const run = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    include: {
      project: true,
      results: {
        // Live results only — a result soft-deleted in a prior continue/
        // watchdog pass is already superseded and must not re-enter completedDomains
        // or the lost-work soft-delete loop below.
        where: { deletedAt: null },
        select: {
          id: true,
          grade: true,
          // New-format successes store grade:null + the canonical
          // grade in gradeRefined. The continue gate must read both, or every
          // completed domain looks unparsed and gets deleted + re-billed.
          gradeRefined: true,
          findingsCompleteAt: true,
          createdAt: true,
          markdownRaw: true,
          auditPrompt: { select: { domain: true } },
        },
      },
    },
  });

  if (!run) throw new Error(`Audit run ${auditRunId} not found`);

  // Defense-in-depth: never re-process a terminal run. The worker has its
  // own guard, but if runAudit is ever called from elsewhere we must not
  // overwrite a terminal run. Includes CANCELED so a canceled-but-queued run
  // short-circuits here instead of doing wasted pre-work before transitionRun
  // fails closed.
  if (isTerminalStatus(run.status)) {
    log.warn("[AuditRunner] Refusing to re-run terminal audit", {
      auditRunId,
      status: run.status,
    });
    return;
  }

  // Domain writes finish before PARSING. A redelivery here owes only the
  // aggregate fields; replaying checkout preparation or paid domains is unsafe.
  if (run.status === "PARSING") {
    return finalizeAuditResults(auditRunId, signal);
  }

  const { project } = run;

  // Capture backend at start — immutable for the entire run
  const { engine } = await resolveAuditBackend(run.engine, {
    allowMissingApiKey: project.useByok,
  });
  const engineModel = await resolveRunModel(engine, run.engineModel);
  // keySource is immutable run metadata — derive the payer from the
  // run, NOT from the mutable project.useByok. The ONLY write allowed here is a
  // one-time back-fill when keySource is null (legacy run predating the field).
  // Never rewrite it when it differs: that would break immutability.
  const keyConfig = isAnthropicKeyEngine(engine)
    ? await resolveClaudeKeyForRun({ keySource: run.keySource, project })
    : { source: "managed" as const };

  if (isAnthropicKeyEngine(engine) && run.keySource == null) {
    await prisma.auditRun.update({
      where: { id: auditRunId },
      data: { keySource: keyConfig.source },
    });
  }

  // A managed-key run with no spend cap turns the platform's
  // own API key into an open tab. The state is deliberate (null = uncapped) but
  // must never be silent — warn once per run so the open tab is visible. CLI
  // engines cost the platform nothing and BYOK runs bill the user, so only the
  // managed-key path is gated here (same predicate as the per-phase cap check).
  if (
    isPlatformBilledEngine(engine) &&
    keyConfig.source === "managed" &&
    computeEffectiveCap(project) === null
  ) {
    log.warn("[Usage] Running without a spend cap", {
      projectId: project.id,
      auditRunId,
      keySource: "managed",
    });
  }

  // The managed spend ≥80%-of-cap observability warn is emitted from the
  // first per-phase cap check below (it already calls assertWithinCap and gets
  // the atWarningThreshold flag) — guarded by `spendWarned` so it fires once.

  const effectiveBranch = branchOfRun(run, project);
  const localPath = resolveLocalPath(project);
  const canReuseSha = canReuseRepoSha(project);
  // A continued run can read HEAD and skip the fetch. A fresh GitHub run
  // checks the clone in the fetch itself, after resolving its credentials.
  const checkHead = continueRun && canReuseSha && run.headSha;
  if (checkHead || !isGithubRepoType(project.repoType)) await ensureSafeClone(project, signal);
  let currentHeadSha = checkHead ? await readRepoRootHeadSha(localPath, signal) : null;

  log.info("[AuditRunner] Starting audit", {
    auditRunId,
    projectId: project.id,
    projectName: project.name,
    engine,
    continueRun,
    repoType: project.repoType,
    branch: effectiveBranch,
    localPath,
  });

  const shouldSkipFetch =
    continueRun &&
    canReuseSha &&
    run.headSha &&
    currentHeadSha !== null &&
    currentHeadSha === run.headSha;

  if (!shouldSkipFetch) {
    await fetchLatestForProject(project, effectiveBranch, { auditRunId }, signal);
  }

  // Verify local path is accessible (post-fetch for github projects)
  try {
    const { access } = await import("fs/promises");
    await access(localPath);
  } catch {
    throw new Error(`Repository path not accessible: ${localPath}`);
  }

  currentHeadSha = await readRepoRootHeadSha(localPath, signal);

  await prisma.auditRun.update({
    where: { id: auditRunId },
    data: {
      branch: effectiveBranch,
      headSha: currentHeadSha,
    },
  });

  // Revert findings on expired AcceptedRisks before starting a new run
  await revertExpiredAcceptedRisks(project.id, auditRunId);

  const wentRunning = await transitionRun(
    auditRunId,
    "RUNNING",
    RUNNER,
    {
      errorMessage: null,
      // Reset the progress clock at the start of *this* attempt so the
      // pre-loop setup window (graph fresh-check, static analyzers) has a full stale
      // budget. Without this a watchdog-requeued run would carry the prior attempt's
      // frozen lastProgressAt into setup and could be flagged stale again mid-setup.
      lastProgressAt: new Date(),
      ...(!continueRun ? { startedAt: new Date() } : {}),
    }
  );
  if (!wentRunning) return;

  let hasGraph = false;
  if (validateEnv().AUDIT_GRAPH_INDEXING_ENABLED) {
    const graphFresh = await ensureGraphFresh(project.id, auditRunId, signal);
    if (graphFresh.status === "failed") {
      await transitionRun(
        auditRunId,
        "FAILED",
        RUNNER,
        {
          failedPhase: "AUDIT",
          errorMessage: graphFresh.errorMessage ?? publicFailureNote("Graph indexing failed"),
          completedAt: new Date(),
        }
      );
      log.error("[AuditRunner] Graph indexing failed — aborting run", {
        auditRunId,
        error: graphFresh.errorMessage,
      });
      return;
    }
    hasGraph = graphFresh.status === "fresh" || graphFresh.status === "indexed";
  }

  const cachedStaticAnalyzerReport =
    continueRun &&
    canReuseSha &&
    currentHeadSha &&
    run.headSha &&
    currentHeadSha === run.headSha
      ? await readCachedStaticAnalyzerReport(auditRunId, currentHeadSha)
      : null;

  const staticAnalyzerReport =
    cachedStaticAnalyzerReport ??
    (await runStaticAnalyzers({
      repoPath: localPath,
      auditRunId,
      projectId: project.id,
      branch: effectiveBranch,
    }));

  if (!cachedStaticAnalyzerReport) {
    await writeCachedStaticAnalyzerReport(
      auditRunId,
      currentHeadSha,
      staticAnalyzerReport
    );
  }

  // The compiled branch. No compiled domain → null, the standard chain.
  const checklist = run.compiledDomains?.length ? await prepareChecklistRun(auditRunId, { hasGraph }) : null;
  if (checklist?.status === "failed") return;

  const prompts = await prisma.auditPrompt.findMany({
    where: { active: true },
    orderBy: { domain: "asc" },
    take: 50,
    include: {
      promptConfigs: {
        where: { projectId: project.id },
      },
    },
  });

  const promptsByDomain = new Map(prompts.map((p) => [p.domain, p]));

  // Comparative runs: build a soft per-domain "already tracked" hint from the
  // previous run's visible non-terminal findings. Best-effort — reconcile is the
  // safety net — so a load failure must not abort the audit.
  let trackedHintsByDomain = new Map<AuditDomain, string>();
  if (run.previousRunId) {
    try {
      const prevFindings = await prisma.finding.findMany({
        where: {
          auditResult: { auditRunId: run.previousRunId },
          visibleInReport: true,
          status: { in: ["OPEN", "RESOLVED"] },
          deletedAt: null, // Hints from live prev findings only
        },
        select: {
          title: true,
          auditResult: { select: { auditPrompt: { select: { domain: true } } } },
        },
        take: 2000,
      });
      trackedHintsByDomain = buildTrackedHintsByDomain(
        prevFindings.map((f) => ({ domain: f.auditResult.auditPrompt.domain, title: f.title }))
      );
    } catch (error) {
      log.warn("[AuditRunner] Failed to build already-tracked hints; continuing", {
        auditRunId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Auto-detect phases on first run for this project
  let projectConfig = parseProjectConfig(project.config);
  const hasDetectedPhases = !!projectConfig.auditPhases;

  // A continued run walks the plan it saved. The project's phases and the active
  // prompts can change after the run starts, and a plan built again would then
  // drop a planned domain from the run without a trace.
  const savedPlan = continueRun ? parseAuditPhasePlan(run.phasePlan) : null;

  if (!savedPlan && !hasDetectedPhases) {
    log.info("[AuditRunner] No phases detected yet — running detection", {
      auditRunId,
      projectId: project.id,
    });
    try {
      // The detection runs and bills on the run's engine, model and payer,
      // resolved once above, not on the instance engine.
      await detectAuditPhases(project.id, localPath, {
        userId: project.userId,
        auditRunId,
        engine,
        engineModel,
        keySource: keyConfig.source,
        signal,
      });
      const refreshed = await prisma.project.findUnique({
        where: { id: project.id },
        select: { config: true },
      });
      projectConfig = parseProjectConfig(refreshed?.config ?? project.config);
    } catch (error) {
      // A cancel is not a detection failure: the run stops here instead of
      // auditing every domain on the default phases.
      rethrowIfCanceled(error, signal);
      log.error("[AuditRunner] Phase detection failed — falling back to defaults", {
        auditRunId,
        projectId: project.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const auditPhases = savedPlan ?? (await getProjectPhases(projectConfig));

  log.info("[AuditRunner] Using phases", {
    auditRunId,
    phaseCount: auditPhases.length,
    source: savedPlan ? "saved" : projectConfig.auditPhases ? "detected" : "default",
  });

  // On continue: the newest live result decides each domain. An evaluated domain
  // is kept and not paid for again. The failed result of another domain is
  // cleaned up only when this walk audits the domain again.
  const completedDomains = new Set<AuditDomain>();
  // The failed result of a domain that also has an older, evaluated one. It stays
  // live until the retry is stored: without it, the older result would stand for
  // the domain, and a restart in between would skip the retry.
  const heldResultIds = new Map<AuditDomain, string>();
  if (continueRun) {
    const newestResults = newestResultPerDomain(run.results);
    for (const result of newestResults) {
      if (isEvaluatedResult(result)) completedDomains.add(result.auditPrompt.domain);
    }
    const domainsWithEvaluated = new Set(
      run.results.filter(isEvaluatedResult).map((result) => result.auditPrompt.domain)
    );

    const walkedDomains = new Set(auditPhases.flat());
    const runDomains = new Set([
      ...(savedPlan?.flat() ?? []),
      ...run.results.map((result) => result.auditPrompt.domain),
    ]);
    const retriedDomains = new Set<AuditDomain>();
    for (const domain of runDomains) {
      if (completedDomains.has(domain)) continue;
      if (promptsByDomain.has(domain) && walkedDomains.has(domain)) {
        retriedDomains.add(domain);
      } else {
        // Its result and findings, if any, are all the run has for the domain.
        log.warn("[AuditRunner] Domain cannot run again, its result stays as it is", {
          auditRunId,
          domain,
        });
      }
    }

    for (const result of run.results) {
      if (!retriedDomains.has(result.auditPrompt.domain) || isEvaluatedResult(result)) continue;

      const lostWorkWhere = { auditResultId: result.id };
      // Read-merge-write: a claude_cli row already holds equivalentCostUsd in
      // metadata, and updateMany would replace the whole JSON column.
      const lostWorkRows = await prisma.apiUsage.findMany({
        where: lostWorkWhere,
        select: { id: true, metadata: true },
      });
      for (const row of lostWorkRows) {
        const existing =
          row.metadata !== null &&
          typeof row.metadata === "object" &&
          !Array.isArray(row.metadata)
            ? row.metadata
            : {};
        await prisma.apiUsage.update({
          where: { id: row.id },
          data: {
            metadata: {
              ...existing,
              lostWork: true,
              trigger: "watchdog_requeue",
              domain: result.auditPrompt.domain,
            },
          },
        });
      }
      const lostWork = await prisma.apiUsage.aggregate({
        where: lostWorkWhere,
        _sum: {
          costUsd: true,
          inputTokens: true,
          outputTokens: true,
          cacheReadTokens: true,
          cacheCreationTokens: true,
        },
      });
      log.warn("[AuditRunner] Lost work on watchdog requeue", {
        auditRunId,
        domain: result.auditPrompt.domain,
        lostWorkCostUsd: lostWork._sum.costUsd?.toString() ?? "0",
        lostWorkTokens:
          (lostWork._sum.inputTokens ?? 0) +
          (lostWork._sum.outputTokens ?? 0) +
          (lostWork._sum.cacheReadTokens ?? 0) +
          (lostWork._sum.cacheCreationTokens ?? 0),
        retryCount: run.retryCount,
      });
      const { domain } = result.auditPrompt;
      // A compiled domain stores its result on its own path, which replaces no
      // live result, so its failed one is retired here.
      if (
        newestResults.includes(result) &&
        domainsWithEvaluated.has(domain) &&
        !checklist?.compiledDomains.has(domain)
      ) {
        heldResultIds.set(domain, result.id);
        continue;
      }
      // Soft-delete instead of hard-delete — preserves lineage. The
      // partial unique index on live findings (deletedAt IS NULL) ignores these
      // rows, so the re-run's re-inserted result/findings won't collide.
      const deletedAt = new Date();
      // The result first, as in `replaceDomainResult`.
      await prisma.auditResult.updateMany({
        where: { id: result.id, deletedAt: null },
        data: { deletedAt },
      });
      await prisma.finding.updateMany({
        where: { auditResultId: result.id, deletedAt: null },
        data: { deletedAt },
      });
    }

    log.info("[AuditRunner] Continuing audit", {
      auditRunId,
      completedDomains: [...completedDomains],
      retryingCount: retriedDomains.size,
    });
  }

  // The run page reads `currentPhase` against this plan to name the domain in
  // progress. The project's phases and the active prompts can change while the
  // run is in flight, so the page must read the plan this execution walks. The
  // page reads the engine to tell a serial walk from a parallel one: a run that
  // names no engine gets the one resolved above (the same back-fill as rescan).
  const needsModel = isCliEngine(engine) && !run.engineModel;
  if (!savedPlan || !run.engine || needsModel) {
    await prisma.auditRun.update({
      where: { id: auditRunId },
      data: {
        ...(savedPlan
          ? {}
          : { phasePlan: buildAuditPhasePlan(auditPhases, promptsByDomain.keys()) }),
        ...(run.engine ? {} : { engine }),
        ...(needsModel ? { engineModel } : {}),
      },
    });
  }

  // One context session for the whole run: the repo walk + branch checkout are
  // memoized across all domains/phases (the claude_api path), instead of being
  // repeated once per domain.
  const contextSession = createContextSession();

  // Set when a BYOK call is rejected mid-run (KeyInvalidError).
  // The user's key status is flipped to "invalid" immediately; the whole run is
  // then FAILED after the current phase with NO managed fallback (a
  // silent fallback would charge the platform for a BYOK user's spend and hide
  // the key problem). Holds the first rejection so the flip/FAIL run once.
  // Holder (not a bare `let`): byokKeyRejected is assigned inside `runOne`, which
  // is passed to a higher-order helper — TS can't track that closure assignment
  // back to a bare `let`, so it reads as `null` at the post-phase check. An object
  // property carries its declared type through unchanged.
  const byokKeyRejected: { error: KeyInvalidError | null } = { error: null };

  // Emit the spend ≥80%-of-cap warn at most once per run.
  let spendWarned = false;

  // One progress-aware heartbeat for the whole domain loop. getProgress
  // returns how many domains have finished, so lastProgressAt advances on real
  // completion — a single wedged domain does not read as "alive = progressing".
  // start/stop (not the closure wrapper) because the loop has early-return branches
  // (cap exceeded, BYOK rejected); finally tears the ticker down on every exit path.
  let domainsProcessed = 0;
  const heartbeat = await startAuditRunHeartbeat(auditRunId, {
    getProgress: () => domainsProcessed,
  });
  // The run's cancel channel. Without it a cancel issued mid-run reaches
  // nothing, and the audit keeps spending on a run whose results are already
  // unwritable (a production run, 2026-08-20 — 2h10m and $65.88 past the stop
  // button).
  const stoppedByCancel = () => {
    if (!signal.aborted) return false;
    log.warn("[AuditRunner] Stopping — run was canceled", {
      auditRunId,
      domainsProcessed,
    });
    return true;
  };
  try {
    // A domain runs once, in the first phase that names it.
    const scheduledDomains = new Set(completedDomains);
    for (let phaseIndex = 0; phaseIndex < auditPhases.length; phaseIndex++) {
      // Cheapest possible exit: a cancel that landed during the previous phase
      // must not buy a whole new phase of engine calls.
      if (stoppedByCancel()) return;

      const phaseNumber = phaseIndex + 1;
      const phaseDomains = auditPhases[phaseIndex];

      await prisma.auditRun.update({
        where: { id: auditRunId },
        data: { currentPhase: phaseNumber },
      });

      // Only what this phase really audits, so the cap check below estimates no
      // domain that is completed or has no active prompt.
      const domainsToRun = [...new Set(phaseDomains)].filter(
        (domain) => promptsByDomain.has(domain) && !scheduledDomains.has(domain)
      );
      domainsToRun.forEach((domain) => scheduledDomains.add(domain));

      // Per-phase cap check (SDK/API paths only — CLI doesn't consume project credit)
      if (
        isPlatformBilledEngine(engine) &&
        keyConfig.source === "managed" &&
        domainsToRun.length > 0
      ) {
        const phaseCost =
          engine === "openrouter"
            ? await computeOpenRouterCost(
                engineModel ?? defaultOpenRouterModelId(),
                P90_TOKENS.AUDIT_PER_DOMAIN.input * domainsToRun.length,
                P90_TOKENS.AUDIT_PER_DOMAIN.output * domainsToRun.length
              )
            : estimateJobCost("AUDIT_SINGLE").times(domainsToRun.length);
        const capCheck = await assertWithinCap({
          projectId: project.id,
          estimatedCost: phaseCost,
        });
        if (!capCheck.ok) {
          await transitionRun(
            auditRunId,
            "FAILED",
            RUNNER,
            {
              failedPhase: "AUDIT",
              errorMessage: publicFailureNote(
                `Project cap exceeded mid-run — remaining phases skipped (phase ${phaseNumber})`
              ),
              completedAt: new Date(),
            }
          );
          log.warn("[AuditRunner] Audit aborted mid-run due to cap", {
            auditRunId,
            projectId: project.id,
            phase: phaseNumber,
            currentSpend: capCheck.currentSpend.toString(),
            effectiveCap: capCheck.effectiveCap.toString(),
            projected: capCheck.projected.toString(),
          });
          return;
        }

        // Warn once (do NOT block) when a capped run has crossed ≥80% of its cap.
        // Consumes assertWithinCap's `atWarningThreshold` (the single source of truth) rather than re-deriving.
        if (capCheck.atWarningThreshold && capCheck.effectiveCap && !spendWarned) {
          spendWarned = true;
          log.warn("[Usage] Spend approaching cap", {
            auditRunId,
            projectId: project.id,
            currentSpend: capCheck.currentSpend.toString(),
            effectiveCap: capCheck.effectiveCap.toString(),
            percent: Math.round(
              (Number(capCheck.currentSpend) / Number(capCheck.effectiveCap)) * 100
            ),
          });
        }
      }

      if (domainsToRun.length === 0) {
        log.info("[AuditRunner] Skipping phase (no domain left to audit)", {
          auditRunId,
          phase: phaseNumber,
        });
        continue;
      }

      log.info("[AuditRunner] Starting phase", {
        auditRunId,
        phase: phaseNumber,
        domains: domainsToRun,
        skipped: phaseDomains.length - domainsToRun.length,
      });

      const phasePrompts = domainsToRun
        .map((domain) => promptsByDomain.get(domain))
        .filter(Boolean) as PromptWithConfig[];

        const runOne = async (
          prompt: PromptWithConfig,
          ctx?: { signal: AbortSignal; abort: () => void }
        ) => {
        // Runner-level attempts. claude_api uses 1 here because its retry now
        // lives inside sendPrompt (typed + backoff); the CLI/SDK
        // engines have no such inner retry, so they get 2 attempts at this layer.
        const maxAttempts = engine === "claude_api" ? 1 : 2;
        const heldResultId = heldResultIds.get(prompt.domain);
        let lastError: unknown;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            if (checklist && checklist.compiledDomains.has(prompt.domain)) {
              await runCompiledDomain(checklist, prompt, ctx?.signal);
              return; // success
            }
            await runDomain(
              auditRunId,
              project.id,
              project.userId,
              project.name,
              localPath,
              effectiveBranch,
              prompt,
              engine,
              engineModel,
              keyConfig,
              staticAnalyzerReport,
              hasGraph,
              trackedHintsByDomain.get(prompt.domain),
              contextSession,
              ctx?.signal,
              heldResultId !== undefined,
              heldResultId
            );
            return; // success
          } catch (error) {
            lastError = error;
            const msg = error instanceof Error ? error.message : String(error);

            // The tokens a failed attempt already paid for go on the ledger
            // first, once per attempt: a cancel returns below, and its turns
            // were billed too.
            await recordLostWork(error, {
              userId: project.userId,
              projectId: project.id,
              auditRunId,
              auditResultId: null,
              domain: prompt.domain,
              engine,
              model: engineModel,
              keySource: keyConfig.source,
              retryAttempt: attempt,
            });

            // A canceled domain is not a failed domain. There is nothing
            // to retry — the run is gone — and a failure placeholder would
            // fabricate a "domain failed" report row for work the user called off.
            // Deliberately keyed on the RUN's signal, not ctx.signal: ctx also
            // carries the fatal-sibling abort, which must keep its placeholder.
            if (isAuditCanceledError(error) || signal.aborted) {
              log.info("[AuditRunner] Domain stopped by cancel", {
                auditRunId,
                domain: prompt.domain,
                attempt,
              });
              return;
            }

            // The answer failed a proof of completeness: write the failure row,
            // with no second paid call. The class decides, not the message text.
            // `isRetryable = false` would not be enough: the loop then starts the
            // next attempt with no delay.
            if (error instanceof AnswerIntegrityError) break;

            // A BYOK key rejected mid-run (401/403 → KeyInvalidError
            // from the shared client). Flip the stored key status to "invalid" once
            // and record the rejection so the run is FAILED after this phase with a
            // clear, user-facing reason — no managed fallback.
            if (error instanceof KeyInvalidError && !byokKeyRejected.error) {
              byokKeyRejected.error = error;
              await prisma.user.update({
                where: { id: project.userId },
                data: { anthropicApiKeyStatus: "invalid" },
              });
              log.error("[AuditRunner] BYOK key rejected mid-run", {
                auditRunId,
                userId: project.userId,
                status: error.status,
              });
            }

            // A fatal class (BYOK key rejected, auth, overloaded) means every
            // sibling domain in this phase will fail the same way — abort the
            // shared controller now to cancel their in-flight LLM calls and stop
            // spend, instead of letting them run to completion or timeout.
            if (ctx && isFatalDomainError(error)) {
              log.error("[AuditRunner] Fatal domain error — aborting phase", {
                auditRunId,
                domain: prompt.domain,
                error: msg,
              });
              ctx.abort();
            }
            const isRetryable =
              msg.includes("timeout") ||
              msg.includes("exited with code null") ||
              msg.includes("429") ||
              /rate/i.test(msg);

            log.error("[AuditRunner] Domain failed", {
              auditRunId,
              domain: prompt.domain,
              attempt,
              maxAttempts,
              retryable: isRetryable,
              error: msg,
            });

            // Don't burn the ~5s backoff if the shared phase controller was already
            // aborted (e.g. a sibling domain hit a fatal error and called ctx.abort()).
            if (isRetryable && attempt < maxAttempts && !ctx?.signal.aborted) {
              const delay = 5_000 * attempt;
              log.info("[AuditRunner] Retrying domain after delay", {
                auditRunId,
                domain: prompt.domain,
                delayMs: delay,
              });
              await new Promise((r) => setTimeout(r, delay));
              continue;
            }
          }
        }

        const failure = publicFailureText(lastError, {
          phase: "domain",
          runId: auditRunId,
          projectId: project.id,
        });
        const failureMarkdown = `# ${prompt.domain} Audit Failed\n\nError: ${failure}`;
        const partialResultFields =
          lastError instanceof SdkLoopError && lastError.partialResult
            ? {
                toolCallsJson: serializeToolCallsForStorage(
                  lastError.partialResult.toolCalls
                ),
                turnCount: lastError.partialResult.turnCount,
                cacheReadInputTokens: lastError.partialResult.cacheReadInputTokens,
                cacheCreationInputTokens:
                  lastError.partialResult.cacheCreationInputTokens,
                exhaustedMaxTurns: lastError.partialResult.exhaustedMaxTurns,
              }
            : {};
        // Both copies, so a reused result cannot serve stale refined text.
        const failureReport = {
          markdownRaw: failureMarkdown,
          markdownRefined: failureMarkdown,
          ...partialResultFields,
        };

        // The held failure has another prompt, so a live result of this prompt is
        // the older audit that did finish. It keeps its report and its findings.
        if (heldResultId) {
          const { count } = await prisma.auditResult.updateMany({
            where: { id: heldResultId, auditPromptId: { not: prompt.id }, deletedAt: null },
            data: failureReport,
          });
          if (count > 0) return;
        }

        // All attempts exhausted. Reuse any live result as an error placeholder
        // so the live-only unique index allows future retries.
        // Soft-delete the prior findings instead of hard-delete; the partial
        // unique index on live rows ignores them, so a later re-run won't collide.
        await prisma.finding.updateMany({
          where: {
            auditResult: {
              auditRunId,
              auditPromptId: prompt.id,
            },
            deletedAt: null,
          },
          data: { deletedAt: new Date() },
        });
        // The @@unique([auditRunId, auditPromptId]) is a partial
        // unique index (live rows only), so Prisma cannot drive an upsert on
        // that key. Resolve the live result by hand: update it if runDomain already
        // inserted one this attempt, otherwise create a fresh placeholder. Any prior
        // soft-deleted result for this domain is ignored by the partial index.
        const placeholderData = { ...failureReport, promptVersion: prompt.version };
        const liveResult = await prisma.auditResult.findFirst({
          where: { auditRunId, auditPromptId: prompt.id, deletedAt: null },
          select: { id: true },
        });
        const placeholder = liveResult
          ? await prisma.auditResult.update({
              where: { id: liveResult.id },
              data: {
                ...placeholderData,
                grade: null,
                score: null,
                findingsCompleteAt: null,
                // Clear the refined grade so the failed domain can be continued
                // and its stale grade is excluded from the overall grade.
                gradeRefined: null,
                cleanupEffort: null,
                refinedSeverityCounts: Prisma.DbNull,
              },
            })
          : await prisma.auditResult.create({
              data: {
                auditRunId,
                auditPromptId: prompt.id,
                ...placeholderData,
              },
            });

        await persistStaticFindingsForResult(
          placeholder.id,
          prepareStaticFindingRows(
            findingsForDomain(staticAnalyzerReport, prompt.domain),
            staticAnalyzerReport
          )
        );
      };

      if (isCliEngine(engine)) {
        // Sequential: one domain at a time. The CLI engines can spend ~8 min per
        // domain, so the cancel check belongs inside this loop — checking only
        // between phases would let a canceled run finish three more domains.
        // No sibling call is in flight on this path, so a fatal domain error has
        // nothing to abort. The run's signal belongs to its watcher.
        const cliCtx = {
          signal,
          abort: () => undefined,
        };
        for (const prompt of phasePrompts) {
          if (stoppedByCancel()) return;
          await runOne(prompt, cliCtx);
          // A domain finished (success OR failure placeholder) = forward
          // progress. The heartbeat reads this counter to advance lastProgressAt.
          domainsProcessed += 1;
        }
      } else {
        // Parallel: all domains in phase at once. `allSettled` keeps one domain's
        // throw from stranding its siblings; the shared AbortController cancels
        // in-flight siblings the moment a fatal class is hit (see runOne).
        const settled = await runDomainsInParallel(
          phasePrompts,
          async (prompt, ctx) => {
            await runOne(prompt, ctx);
            domainsProcessed += 1;
          },
          signal
        );
        // runOne writes a placeholder for a failed domain, so a rejection means
        // that the domain can have no row at all. The finalize step counts it as
        // not audited; this log is the only record of the cause.
        for (const [index, outcome] of settled.entries()) {
          if (outcome.status === "fulfilled") continue;
          const error: unknown = outcome.reason;
          if (signal.aborted || isAuditCanceledError(error)) continue;
          log.error("[AuditRunner] Domain operation rejected", {
            auditRunId,
            domain: phasePrompts[index].domain,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // runOne absorbs a run abort to avoid fabricating a failure result. The
      // final phase has no next-loop check, so stop before phase/finalize writes.
      if (stoppedByCancel()) return;

      // The BYOK key was rejected during this phase. The status is
      // already flipped to "invalid"; FAIL the run now with a clear reason and stop
      // — do not start the next phase and do not fall back to the managed key.
      if (byokKeyRejected.error) {
        // Capture before the await so the narrowed type survives the suspension point.
        const rejection = byokKeyRejected.error;
        await transitionRun(
          auditRunId,
          "FAILED",
          RUNNER,
          {
            failedPhase: "AUDIT",
            errorMessage: publicFailureNote(
              "Your Anthropic API key was rejected mid-run. Test or replace it in Settings → Integrations."
            ),
            completedAt: new Date(),
          }
        );
        log.error("[AuditRunner] Audit failed — BYOK key rejected mid-run", {
          auditRunId,
          projectId: project.id,
          userId: project.userId,
          phase: phaseNumber,
          status: rejection.status,
        });
        return;
      }
    }
  } finally {
    // Stop on every exit — normal completion, the early returns above,
    // or a throw from runOne (infra failure) — so the ticker never leaks past the
    // phase loop onto a terminal run.
    heartbeat.stop();
  }

  if (stoppedByCancel()) return;
  if (checklist) await finalizeChecklistRun(checklist);

  if (stoppedByCancel()) return;
  const wentParsing = await transitionRun(auditRunId, "PARSING", RUNNER);
  if (!wentParsing) return;

  await finalizeAuditResults(auditRunId, signal);
}

async function finalizeAuditResults(auditRunId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { coverage, overallGradeRefined, overallCleanupEffort } = await computeRunOverallGrade(
    prisma,
    auditRunId
  );
  const { planned, evaluated } = coverage;
  const notEvaluated = planned - evaluated;

  // Too little was audited to report: more than half of the run's domains have
  // no valid result, or the run has no domain at all.
  if (planned === 0 || notEvaluated > planned / 2) {
    log.error("[AuditRunner] Run has too many failures", {
      auditRunId,
      failedDomains: notEvaluated,
      totalDomains: planned,
    });
    // With no domain there is no failure to describe: the generic text stays.
    if (planned === 0) throw new Error("0/0 domains failed");
    const reason = await failureReasonOfRun(auditRunId, coverage);
    throw new DomainsFailedError(notEvaluated, planned, reason, auditRunId);
  }

  // Write the derived grade/effort via the canonical-field helper so a
  // concurrent cancel/fail (which may have terminalized this run between the PARSING
  // transition and now) is not silently clobbered — it refuses CANCELED/FAILED rows.
  signal.throwIfAborted();
  await updateAuditRunCanonicalFields(
    auditRunId,
    {
      overallGradeRefined,
      overallCleanupEffort,
      gradingModel: "ceiling_v1",
      ...(coverage.complete ? {} : { errorMessage: partialRunNote(coverage) }),
    },
    RUNNER
  );

  log.info("[AuditRunner] Audit completed", {
    auditRunId,
    overallGradeRefined,
    successDomains: evaluated,
    failedDomains: notEvaluated,
    totalDomains: planned,
  });
}

/** Why the run failed, when every domain that was not audited has the same public reason. */
async function failureReasonOfRun(
  auditRunId: string,
  { notEvaluated }: RunCoverage
): Promise<string | null> {
  // A domain with no result has no stored reason.
  if (notEvaluated.some(({ outcome }) => outcome === "MISSING")) return null;
  const results = await prisma.auditResult.findMany({
    where: {
      auditRunId,
      deletedAt: null,
      auditPrompt: { domain: { in: notEvaluated.map(({ domain }) => domain) } },
    },
    select: { ...COVERAGE_RESULT_SELECT, markdownRaw: true },
  });
  return sharedFailureReason(newestResultPerDomain(results));
}

/** The public note of a run that finished without every domain. */
function partialRunNote({ evaluated, planned }: RunCoverage) {
  return publicFailureNote(`${evaluated}/${planned} domains completed successfully`);
}

export async function runSingleDomain(
  projectId: string,
  domain: AuditDomain,
  options?: {
    engine?: string | null;
    engineModel?: string | null;
    keySource?: KeySource;
    auditRunId?: string;
    /**
     * Called before each phase starts, so the domain page can show the steps.
     * The audit-one worker writes the phase into its lock.
     */
    onPhase?: (phase: AuditOnePhase) => Promise<void> | void;
    /** Independent of the run watcher. A lock loss also stops a completed report's re-audit. */
    lockSignal?: AbortSignal;
    /** The run's cancel signal. Without one, a run this call owns is watched here. */
    signal?: AbortSignal;
  }
): Promise<void> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
  });
  if (!project) throw new Error(`Project ${projectId} not found`);

  const prompt = await prisma.auditPrompt.findFirst({
    where: { domain, active: true },
    include: {
      promptConfigs: { where: { projectId } },
    },
  });
  if (!prompt) throw new Error(`No active audit prompt for ${domain}`);

  // Find or create an audit run for single-domain results. The durable
  // audit-one queue path resolves the target run up front (so the route can return
  // its id) and hands it over as `options.auditRunId` — re-score that exact run.
  // Legacy/in-process callers fall back to the run behind the project's grade.
  let run = options?.auditRunId
    ? await prisma.auditRun.findFirst({
        where: { id: options.auditRunId, projectId, deletedAt: null },
      })
    : await prisma.auditRun.findFirst({
        where: { projectId, ...LAST_COMPLETED_RUN_ARGS.where },
        orderBy: LAST_COMPLETED_RUN_ARGS.orderBy,
      });

  // We own the run's terminal lifecycle (may flip it to FAILED on error) when it is
  // a brand-new run or a still-active run we were handed — but NOT when re-scoring an
  // already-COMPLETED report, where a failed re-score must leave the report intact.
  const ownsRunLifecycle = !run || run.status !== "COMPLETED";

  if (!run) {
    const { engine } = await resolveAuditBackend(options?.engine, {
      allowMissingApiKey: options?.keySource === "byok",
    });
    const engineModel = await resolveRunModel(engine, options?.engineModel);
    run = await withSlugRetry(async () => {
      const slug = await generateRunSlug({
        projectId,
        createdAt: new Date(),
        client: prisma,
      });
      // Allocate runNumber via the shared counter (self-committing atomic
      // UPDATE; gap-on-failure acceptable, same as arId).
      const runNumber = await allocateRunNumber(projectId, prisma);
      return prisma.auditRun.create({
        data: {
          projectId,
          slug,
          runNumber,
          engine,
          engineModel,
          status: "RUNNING",
          triggeredBy: "manual",
          startedAt: new Date(),
        },
      });
    });
  }

  const onPhase = options?.onPhase;
  // The report describes the branch the run audited, so the new result reads it too.
  const branch = branchOfRun(run, project);

  // A run this call owns can be canceled while it works, so it is watched. A
  // re-score of a COMPLETED report cannot be canceled and needs no watcher.
  const ownWatcher =
    ownsRunLifecycle && !options?.signal ? await watchRunCancellation(run.id) : null;
  const runSignal = options?.signal ?? ownWatcher?.signal;
  const signal = options?.lockSignal && runSignal
    ? AbortSignal.any([runSignal, options.lockSignal])
    : options?.lockSignal ?? runSignal;

  try {
    signal?.throwIfAborted();
    await onPhase?.("preparing");

    // A single-domain re-run has no repo-clone phase before it, so it brings
    // the checkout up to date itself: the GitHub clone is fetched below, and a
    // filesystem working copy is refreshed from its source here.
    // The refresh runs before the old result is retired, so a source that
    // cannot be read leaves the completed report as it was.
    if (!isGithubRepoType(project.repoType)) {
      await materializeFsWorkingCopy({
        projectId: project.id,
        sourcePath: project.repoPath,
        branch,
      }, { signal });
    }

    const localPath = resolveLocalPath(project);

    await fetchLatestForProject(project, branch, {
      domain,
      auditRunId: run.id,
    }, signal);

    // A re-audit has its own launch gate. Older callers use the original run's payer.
    const keySource = options?.keySource ?? run.keySource;
    const { engine } = await resolveAuditBackend(options?.engine ?? run.engine, {
      allowMissingApiKey: keySource == null ? project.useByok : keySource === "byok",
    });
    // Older queued jobs did not record the payer. A CLI or OpenRouter report's
    // "managed" value cannot authorize spending the instance's Anthropic key.
    if (!ownsRunLifecycle && options?.keySource == null &&
        isAnthropicKeyEngine(engine) && !isAnthropicKeyEngine(run.engine)) {
      throw new Error("The payment source is missing. Start the re-audit again.");
    }
    const engineModel = await resolveRunModel(
      engine, modelForDomain(engine, options?.engineModel, run)
    );
    const keyConfig = isAnthropicKeyEngine(engine)
      ? await resolveClaudeKeyForRun({ keySource, project })
      : { source: "managed" as const };
    const selection = { engine, engineModel, keySource: keyConfig.source };

    // A separately authorized re-score must never relabel the completed report.
    const canBackfill = ownsRunLifecycle || options?.keySource == null;
    if (canBackfill && !run.engine) {
      await prisma.auditRun.update({
        where: { id: run.id },
        data: selection,
      });
    } else if (canBackfill && run.keySource == null) {
      await prisma.auditRun.update({
        where: { id: run.id },
        data: { keySource: keyConfig.source },
      });
    }

    let rescanHasGraph = false;
    if (validateEnv().AUDIT_GRAPH_INDEXING_ENABLED) {
      const graphFresh = await ensureGraphFresh(project.id, run.id, signal);
      if (graphFresh.status === "failed") {
        throw new Error(
          `Graph indexing failed for rescan: ${graphFresh.errorMessage ?? "unknown"}`
        );
      }
      rescanHasGraph = graphFresh.status === "fresh" || graphFresh.status === "indexed";
    }

    const staticAnalyzerReport = await runStaticAnalyzers({
      repoPath: localPath,
      auditRunId: run.id,
      projectId: project.id,
      branch,
    });

    const liveResultWhere = {
      auditRunId: run.id,
      auditPromptId: prompt.id,
      deletedAt: null,
    };
    const matchableResultSelect = {
      id: true,
      grade: true,
      gradeRefined: true,
      findingsCompleteAt: true,
    } as const;
    const previousLive = await prisma.auditResult.findFirst({
      where: liveResultWhere,
      orderBy: { createdAt: "desc" },
      select: matchableResultSelect,
    });

    // The per-domain heartbeat does not live inside runDomain (it wraps
    // runAudit's loop), so wrap this standalone single-domain call here to keep it
    // covered. No getProgress — a single in-flight domain has no completion counter, so
    // legacy proof-of-life is correct; AUDIT_DOMAIN_TIMEOUT_MS bounds it well under the
    // stale window regardless.
    await onPhase?.("auditing");
    try {
      await withAuditRunHeartbeat(run.id, () =>
        runDomain(
          run.id,
          project.id,
          project.userId,
          project.name,
          localPath,
          branch,
          prompt,
          engine,
          engineModel,
          keyConfig,
          staticAnalyzerReport,
          rescanHasGraph,
          undefined,
          undefined,
          signal,
          // The domain's old result stays live until runDomain writes the new one
          // (replaceDomainResult), so the report never shows the domain empty.
          true
        )
      );
    } catch (error) {
      // The single attempt's paid tokens go on the ledger, as in the full run,
      // before the failure or the cancel goes up.
      await recordLostWork(error, {
        userId: project.userId,
        projectId: project.id,
        auditRunId: run.id,
        auditResultId: null,
        domain: prompt.domain,
        engine,
        model: engineModel,
        keySource: keyConfig.source,
        retryAttempt: 1,
      });
      throw error;
    }

    const rescannedResult = await prisma.auditResult.findFirst({
      // runDomain soft-deleted the prior result for this domain when it
      // wrote the new one; match only the fresh LIVE result, or refinement would be
      // scoped to the soft-deleted row.
      where: liveResultWhere,
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (rescannedResult) {
      await onPhase?.("checking");
      await refineAuditRun(run.id, {
        scopeAuditResultId: rescannedResult.id,
        selection,
        ...(signal ? { signal } : {}),
      });
    }

    if (
      validateEnv().AUDIT_DOMAIN_MATCH_ENABLED &&
      previousLive &&
      rescannedResult &&
      rescannedResult.id !== previousLive.id &&
      isMatchableResult(previousLive)
    ) {
      const matchContext = {
        auditRunId: run.id,
        olderResultId: previousLive.id,
        newerResultId: rescannedResult.id,
      };
      try {
        const [replaced, refined] = await Promise.all([
          prisma.auditResult.findFirst({
            where: { id: previousLive.id, deletedAt: { not: null } },
            select: { id: true },
          }),
          prisma.auditResult.findFirst({
            where: { ...liveResultWhere, id: rescannedResult.id },
            select: matchableResultSelect,
          }),
        ]);
        if (replaced && refined && isMatchableResult(refined)) {
          await onPhase?.("matching");
          const match = await runDomainMatch({
            ...matchContext,
            trigger: "REAUDIT",
            ...selection,
            ...(signal ? { signal } : {}),
          });
          if (match.status === "FAILED") {
            log.error("[AuditRunner] Single domain finding match failed", {
              ...matchContext,
              matchId: match.matchId,
              errorCode: match.errorCode,
              errorMessage: match.errorMessage,
            });
          }
        }
      } catch (error) {
        // A canceled run stops here; only a real match failure is logged and passed over.
        rethrowIfCanceled(error, signal);
        log.error("[AuditRunner] Single domain finding match failed", {
          ...matchContext,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    await onPhase?.("scoring");

    const { coverage, overallGradeRefined, overallCleanupEffort } = await computeRunOverallGrade(
      prisma,
      run.id
    );
    // `completedAt` orders the runs. A re-audit of an older run must not make it the latest.
    const isOlderRun = !ownsRunLifecycle && (await isSupersededRun(project, run));
    // E-m2: deliberate canonical-field write, NOT a lifecycle transition. The
    // re-score-in-place path (audit-one / rescan) operates on a run that is
    // already COMPLETED and re-writes status:"COMPLETED" as a self-loop. There is
    // no COMPLETED→COMPLETED edge in the transition table (and adding one is risky),
    // so this intentionally bypasses transitionRun via updateAuditRunCanonicalFields
    // — it only refreshes the grade/effort fields, the run never leaves COMPLETED.
    await updateAuditRunCanonicalFields(
      run.id,
      {
        overallGradeRefined,
        overallCleanupEffort,
        gradingModel: "ceiling_v1",
        // The only text on a COMPLETED run is its partial note, and this
        // re-audit can change the number in it or end the need for it.
        errorMessage: coverage.complete ? null : partialRunNote(coverage),
        status: "COMPLETED",
        ...(isOlderRun ? {} : { completedAt: new Date() }),
      },
      RUNNER
    );

    log.info("[AuditRunner] Single domain audit completed", {
      projectId,
      domain,
      auditRunId: run.id,
    });
  } catch (error) {
    if (ownsRunLifecycle) {
      await transitionRun(
        run.id,
        "FAILED",
        RUNNER,
        {
          failedPhase: "AUDIT",
          errorMessage: publicFailureText(error, { phase: "audit", runId: run.id, projectId }),
          completedAt: new Date(),
        }
      );
    }
    throw error;
  } finally {
    ownWatcher?.stop();
  }
}
