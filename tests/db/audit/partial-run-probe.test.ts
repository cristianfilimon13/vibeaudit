import { strFromU8, unzipSync } from "fflate";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";
import type { AuditJobData } from "@/lib/queue/audit-queue";
import { dbClient } from "../setup";
import { auditLedger, seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// One partial run from end to end, read back through every surface: the processor
// of the worker, the real `runAudit`, the real refinement and the real route
// handlers, on PostgreSQL. The run has one domain with findings, one clean domain,
// one domain whose answer was interrupted and one that the database refused to
// store. A reader must get the same state, grade, score and counts of a domain
// from the run, the project, its own file and the archive. Then a re-audit of the
// two domains without a result completes the run.
//
// Only the edges are simulated: the engine, the quality calls, Redis, the graph,
// the static analyzers, the session and the HTTP call that sends an e-mail.

const mocks = vi.hoisted(() => ({
  sendPrompt: vi.fn(),
  sendPromptViaCli: vi.fn(async (): Promise<never> => {
    throw new Error("The run must use its own engine");
  }),
  sendQualityPrompt: vi.fn(),
  getAuthSession: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
  // The mail client calls `fetch`. Any other address is a call to a real provider.
  fetch: vi.fn<(url: string, init: { body: string }) => Promise<Response>>(async (url) => {
    if (url !== "https://api.resend.com/emails") throw new Error("A test must not use the network");
    return Response.json({ id: "synthetic-mail" });
  }),
  database: { refusedPromptId: null as string | null, refusedWrites: 0 },
}));

// The real client. While `refusedPromptId` is set, it refuses to store a result of
// that one prompt, also inside a transaction.
vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("../setup")).dbClient.$extends({
    query: {
      auditResult: {
        async create({ args, query }) {
          if (args.data.auditPromptId !== mocks.database.refusedPromptId) return query(args);
          mocks.database.refusedWrites += 1;
          throw new Error("Synthetic database outage");
        },
      },
    },
  }),
}));
vi.mock("@/lib/logger", () => ({ log: mocks.log }));
// An empty Redis: each read is a miss and each lock is free.
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: async () => null,
    set: async () => "OK",
    mget: async (...keys: string[]) => keys.map(() => null),
    pipeline: () => {
      const replies: [null, "OK"][] = [];
      const add = () => replies.push([null, "OK"]);
      return { set: add, del: add, exec: async () => replies };
    },
  }),
}));
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));
vi.mock("@/lib/audit/claude-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/claude-client")>()),
  sendPrompt: (...args: unknown[]) => mocks.sendPrompt(...args),
}));
vi.mock("@/lib/audit/claude-cli-client", () => ({ sendPromptViaCli: mocks.sendPromptViaCli }));
vi.mock("@/lib/audit/graph/fresh", () => ({ ensureGraphFresh: async () => ({ status: "no-graph" }) }));
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: async () => ({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: () => "",
  findingsForDomain: () => [],
  persistStaticFindingsForResult: async () => 0,
}));
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: async () => {
    throw new Error("phase detection must not run: the project has stored phases");
  },
}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/api/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/helpers")>()),
  getAuthSession: mocks.getAuthSession,
}));

type CapturedProcessor = (job: {
  id: string;
  name: string;
  queueName: string;
  data: ReturnType<typeof signJobData<AuditJobData>>;
}) => Promise<void>;

const workerState = vi.hoisted(() => ({ processor: null as CapturedProcessor | null }));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: CapturedProcessor,
  ) {
    workerState.processor = processor;
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
  Queue: class {
    constructor() {
      throw new Error("Nothing here must open a queue");
    }
  },
  Job: class Job {},
  DelayedError: class extends Error {},
}));

import { GET as listProjects } from "@/app/api/projects/route";
import { GET as getProject } from "@/app/api/projects/[id]/route";
import { GET as listRuns } from "@/app/api/projects/[id]/runs/route";
import { GET as getRun } from "@/app/api/runs/[id]/route";
import { GET as getComparison } from "@/app/api/runs/[id]/compare/[previousId]/route";
import { GET as exportRun } from "@/app/api/runs/[id]/export/route";
import { GET as getSeverityCounts } from "@/app/api/runs/[id]/export/severity-counts/route";
import { GET as getStatus } from "@/app/api/runs/[id]/status/route";
import { classifyStopReason } from "@/lib/audit/answer-integrity";
import type { ClaudeResponse } from "@/lib/audit/claude-client";
import {
  coverageMessage,
  notAuditedReason,
  type DomainOutcome,
  type RunCoverage,
} from "@/lib/audit/coverage-message";
import { computeRunOverallGrade } from "@/lib/audit/run-overall-grade";
import { emptySeverityCount, severityOrder, type SeverityCount } from "@/lib/findings/grade";
import type { LiveGrade } from "@/lib/findings/live-grade";
import { startAuditWorker, stopAuditWorker } from "@/lib/queue/audit-worker";
import { signJobData } from "@/lib/queue/signing";

const WITH_FINDINGS = "SECURITY";
const CLEAN = "ACCESSIBILITY";
const INTERRUPTED = "PERFORMANCE";
const NOT_STORED = "DEVOPS";
const DOMAINS = [WITH_FINDINGS, CLEAN, INTERRUPTED, NOT_STORED] as const;
type ProbeDomain = (typeof DOMAINS)[number];

const APP_URL = "https://vibeaudit.example.com";

// The evidence rules read the seeded `src/api.ts`. A title that shares no word
// with the cited line hides its finding.
const CITED_LINE = "export const ok = true;";
const H_01 = { ref: "H-01", title: "Export accepts any input", file: "src/api.ts", line: 1 };
const H_02 = { ref: "H-02", title: "Const guard is missing", file: "src/api.ts", line: 1 };
const M_01 = { ref: "M-01", title: "Flag is always true", file: "src/api.ts", line: 1 };
const L_01 = { ref: "L-01", title: "Export blocks the event loop", file: "src/api.ts", line: 1 };
// The reviewer lowers H-01, so a surface that counts the severity of the auditor
// differs from the others.
const LOWERED_TO_MEDIUM = H_01.title;

type Answer = Pick<ClaudeResponse, "content" | "completion">;

/** The answer of the API engine, with the stop reason that the API sent. */
function answer(content: string, stopReason: "end_turn" | "max_tokens" = "end_turn"): Answer {
  return { content, completion: classifyStopReason(stopReason) };
}

const PERFORMANCE_REPORT = syntheticReport({ domain: INTERRUPTED, findings: [L_01] });

// The interrupted answer is a full report. Only the signal of the engine shows
// that it is not the final text.
const answers: Record<ProbeDomain, Answer> = {
  [WITH_FINDINGS]: answer(syntheticReport({ domain: WITH_FINDINGS, findings: [H_01, H_02, M_01] })),
  [CLEAN]: answer(syntheticReport({ domain: CLEAN, findings: [] })),
  [INTERRUPTED]: answer(PERFORMANCE_REPORT, "max_tokens"),
  [NOT_STORED]: answer(syntheticReport({ domain: NOT_STORED, findings: [] })),
};

const USAGE = {
  model: "claude-sonnet-4-6",
  inputTokens: 100,
  outputTokens: 20,
  tokensUsed: 120,
  durationMs: 1,
} satisfies Partial<ClaudeResponse>;

/** The domain that a prompt of the runner audits. */
function domainOf(userPrompt: string): ProbeDomain {
  const domain = DOMAINS.find((name) => userPrompt.startsWith(`Domain: ${name}\n`));
  if (!domain) throw new Error("The engine got a prompt that this run does not expect");
  return domain;
}

async function answerAudit(_system: string, user: string): Promise<ClaudeResponse> {
  return { ...USAGE, ...answers[domainOf(user)] };
}

/** The reviewer confirms each finding with a quote, and lowers one of them. */
async function reviewFindings(_system: string, user: string) {
  const { findings } = JSON.parse(user) as { findings: { findingId: string }[] };
  const lowered = await dbClient.finding.findMany({
    where: { id: { in: findings.map(({ findingId }) => findingId) }, title: LOWERED_TO_MEDIUM },
    select: { id: true },
  });
  const results = findings.map(({ findingId }) => ({
    findingId,
    verdict: "VERIFIED",
    reason: "The snippet shows it.",
    citation: CITED_LINE,
    reviewedSeverity: lowered.some(({ id }) => id === findingId) ? "MEDIUM" : null,
  }));
  return { response: { ...USAGE, content: JSON.stringify({ results }) }, viaCli: false };
}

/** The domains the engine audited since the last clear, in the order of the plan. */
function auditedDomains(): ProbeDomain[] {
  const audited = mocks.sendPrompt.mock.calls.map(([, user]) => domainOf(user));
  return [...audited].sort((a, b) => DOMAINS.indexOf(a) - DOMAINS.indexOf(b));
}

async function processJob(data: AuditJobData): Promise<void> {
  startAuditWorker();
  if (!workerState.processor) throw new Error("Audit worker processor was not captured");
  await workerState.processor({
    id: "job-1",
    name: "audit-run",
    queueName: "audit-runs",
    data: signJobData("audit-runs", "audit-run", data),
  });
}

function signIn(userId: string | null): void {
  mocks.getAuthSession.mockResolvedValue(
    userId === null ? null : { user: { id: userId, role: "USER", isSuperAdmin: false } },
  );
}

const request = (path: string) => new NextRequest(`http://localhost${path}`);
const context = (id: string) => ({ params: Promise.resolve({ id }) });

async function body<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

/** What a reader learns about one domain, whatever the surface. */
interface DomainView {
  audited: boolean;
  grade: string | null;
  score: number | null;
  cleanupEffort: string | null;
  counts: SeverityCount;
}

interface RunBody {
  status: string;
  coverage: RunCoverage;
  expectedDomainCount: number;
  overallGrade: string | null;
  overallGradeRefined: string | null;
  overallCleanupEffort: string | null;
  baselineGrade: string | null;
  errorMessage: string | null;
  liveGrade: LiveGrade;
  results: {
    id: string;
    domainFailed: boolean;
    failureReason: string | null;
    grade: string | null;
    score: number | null;
    severityCounts: SeverityCount;
    auditPrompt: { domain: AuditDomain };
  }[];
}

interface StatusBody {
  status: string;
  overallGrade: string | null;
  errorMessage: string | null;
  coverage: RunCoverage;
}

interface ListedProject {
  id: string;
  coverage: RunCoverage | null;
  overallGrade: string | null;
  overallCleanupEffort: string | null;
  score: number | null;
  findingCount: number;
  severityCounts: SeverityCount;
}

interface ProjectBody {
  coverage: RunCoverage | null;
  latestCompletedRunId: string | null;
  overallCleanupEffort: string | null;
  liveGrade: (LiveGrade["overall"] & { allClear: boolean }) | null;
  latestScores: {
    domain: AuditDomain;
    outcome: DomainOutcome | null;
    grade: string | null;
    score: number | null;
    cleanupEffort: string | null;
    findingsCount: number;
    severityCounts: SeverityCount;
  }[];
  auditRuns: { id: string; trendScore: number | null; partial: boolean }[];
}

interface ListedRun {
  id: string;
  overallGrade: string | null;
  score: number | null;
  findingCount: number | null;
  coverage: RunCoverage | null;
}

// The job goes through four audits, the refinement and the real locks. On a loaded
// machine that can pass the 10 s default of a hook.
const JOB_TIMEOUT_MS = 60_000;

describe("a partial run on every surface (real DB)", { timeout: JOB_TIMEOUT_MS }, () => {
  let run: SeededAuditRun;
  let otherUserId: string | undefined;

  beforeAll(async () => {
    vi.stubGlobal("fetch", mocks.fetch);
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic");
    vi.stubEnv("RESEND_API_KEY", "synthetic");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", APP_URL);
    mocks.sendPrompt.mockImplementation(answerAudit);
    mocks.sendQualityPrompt.mockImplementation(reviewFindings);

    // The CLI engines audit one domain at a time and stop on a refused write. Only
    // an engine that audits the domains of a phase together goes on without one.
    run = await seedAuditRun(DOMAINS, { engine: "claude_api" });
    const other = await dbClient.user.create({
      data: { email: `partial-probe-${crypto.randomUUID()}@example.com` },
    });
    otherUserId = other.id;

    // One outage, two refused writes: the runner answers a refused result with a
    // failure note for the same domain. Refuse the result alone, and the domain
    // has a FAILED row. It has no row at all only when the note is refused too.
    mocks.database.refusedPromptId = run.promptIds[DOMAINS.indexOf(NOT_STORED)];
    await processJob({ auditRunId: run.runId });
    mocks.database.refusedPromptId = null;

    // The worker does not wait for the e-mail.
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled(), { timeout: 10_000 });
    signIn(run.userId);
  }, JOB_TIMEOUT_MS);

  afterAll(async () => {
    mocks.database.refusedPromptId = null;
    await stopAuditWorker();
    await run?.cleanup();
    if (otherUserId) await dbClient.user.deleteMany({ where: { id: otherUserId } });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }, JOB_TIMEOUT_MS);

  /** Every JSON answer that describes the run, for the signed-in user. */
  async function readSurfaces() {
    const { runId, projectId } = run;
    const detail = await body<RunBody>(await getRun(request(`/api/runs/${runId}`), context(runId)));
    const status = await body<StatusBody>(await getStatus(request(`/api/runs/${runId}/status`), context(runId)));
    const project = await body<ProjectBody>(await getProject(request(`/api/projects/${projectId}`), context(projectId)));
    const projects = await body<{ data: ListedProject[] }>(await listProjects(request("/api/projects")));
    const runs = await body<{ data: ListedRun[] }>(
      await listRuns(request(`/api/projects/${projectId}/runs`), context(projectId)),
    );
    const { counts } = await body<{ counts: SeverityCount }>(
      await getSeverityCounts(request(`/api/runs/${runId}/export/severity-counts`), context(runId)),
    );
    expect(projects.data.map(({ id }) => id)).toEqual([projectId]);
    expect(runs.data.map(({ id }) => id)).toEqual([runId]);
    return { detail, status, project, listed: projects.data[0], listedRun: runs.data[0], exported: counts };
  }
  type Surfaces = Awaited<ReturnType<typeof readSurfaces>>;

  /** The file of one domain, or null when the filter leaves the domain out. */
  async function readFile(domain: AuditDomain, severity?: string) {
    const filter = severity ? `&severity=${severity}` : "";
    const response = await exportRun(
      request(`/api/runs/${run.runId}/export?domain=${domain}${filter}`),
      context(run.runId),
    );
    if (response.status === 404) return null;
    expect(response.status).toBe(200);
    const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1];
    if (!name) throw new Error(`The file of ${domain} has no name`);
    return { name, markdown: await response.text() };
  }

  /** The files of the archive by name. Empty when the filter leaves every domain out. */
  async function readArchive(severity?: string): Promise<Record<string, string>> {
    const filter = severity ? `?severity=${severity}` : "";
    const response = await exportRun(request(`/api/runs/${run.runId}/export${filter}`), context(run.runId));
    if (response.status === 404) return {};
    expect(response.status).toBe(200);
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
    return Object.fromEntries(Object.entries(files).map(([name, content]) => [name, strFromU8(content)]));
  }

  async function readFiles(): Promise<Record<ProbeDomain, string>> {
    const files = {} as Record<ProbeDomain, string>;
    for (const domain of DOMAINS) {
      const file = await readFile(domain);
      if (!file) throw new Error(`${domain} has no file`);
      files[domain] = file.markdown;
    }
    return files;
  }

  function outcomeOf(coverage: RunCoverage, domain: AuditDomain): DomainOutcome {
    return coverage.notEvaluated.find((entry) => entry.domain === domain)?.outcome ?? "EVALUATED";
  }

  function viewInRun({ coverage, liveGrade, results }: RunBody, domain: AuditDomain): DomainView {
    const result = results.find(({ auditPrompt }) => auditPrompt.domain === domain);
    const live = result ? liveGrade.domains[result.id] : null;
    return {
      audited: outcomeOf(coverage, domain) === "EVALUATED",
      grade: live?.grade ?? null,
      score: live?.score ?? null,
      cleanupEffort: live?.cleanupEffort ?? null,
      counts: live?.counts ?? emptySeverityCount(),
    };
  }

  function viewInProject({ latestScores }: ProjectBody, domain: AuditDomain): DomainView {
    const scores = latestScores.filter((score) => score.domain === domain);
    expect(scores).toHaveLength(1);
    const { outcome, grade, score, cleanupEffort, severityCounts } = scores[0];
    return { audited: outcome === "EVALUATED", grade, score, cleanupEffort, counts: severityCounts };
  }

  /**
   * Reads the head of a report. Only the report of a domain that was not audited can
   * have no counts line: it then lists no finding.
   */
  function viewInFile(markdown: string): DomainView {
    const line = (label: string) => new RegExp(`^${label}: (.+)$`, "m").exec(markdown)?.[1] ?? null;
    const graded = /^([A-F]) \((\d+)\/100\)$/.exec(line("Grade") ?? "");
    const audited = line("Status") !== "Not audited";
    const countsLine = line("Active severity counts");
    const counts = emptySeverityCount();
    if (audited || countsLine !== null) {
      for (const severity of severityOrder) {
        const count = new RegExp(`${severity}: (\\d+)`).exec(countsLine ?? "")?.[1];
        if (count === undefined) throw new Error(`The report has no ${severity} count`);
        counts[severity] = Number(count);
      }
    }
    return {
      audited,
      grade: graded?.[1] ?? null,
      score: graded ? Number(graded[2]) : null,
      cleanupEffort: line("Cleanup effort"),
      counts,
    };
  }

  /** Every place that can show an overall grade. */
  function overallGrades({ detail, status, project, listed, listedRun }: Surfaces) {
    return {
      runLive: detail.liveGrade.overall.grade,
      runBaseline: detail.baselineGrade,
      runOverall: detail.overallGrade,
      runRefined: detail.overallGradeRefined,
      status: status.overallGrade,
      project: project.liveGrade?.grade,
      projectsList: listed.overallGrade,
      runsList: listedRun.overallGrade,
    };
  }

  function overallScores({ detail, project, listed, listedRun }: Surfaces) {
    return {
      run: detail.liveGrade.overall.score,
      project: project.liveGrade?.score,
      trend: project.auditRuns[0].trendScore,
      projectsList: listed.score,
      runsList: listedRun.score,
    };
  }

  function overallEfforts({ detail, project, listed }: Surfaces) {
    return {
      runLive: detail.liveGrade.overall.cleanupEffort,
      runStored: detail.overallCleanupEffort,
      projectLive: project.liveGrade?.cleanupEffort,
      project: project.overallCleanupEffort,
      projectsList: listed.overallCleanupEffort,
    };
  }

  function coverages({ detail, status, project, listed, listedRun }: Surfaces) {
    return {
      run: detail.coverage,
      status: status.coverage,
      project: project.coverage,
      projectsList: listed.coverage,
      runsList: listedRun.coverage,
    };
  }

  /** The same value under every name of `record`. */
  function everywhere<T>(record: Record<string, unknown>, value: T): Record<string, T> {
    return Object.fromEntries(Object.keys(record).map((name) => [name, value]));
  }

  const total = (counts: SeverityCount) => severityOrder.reduce((sum, severity) => sum + counts[severity], 0);

  /** Each domain reads the same in the run, in the project, in its file and in the archive. */
  async function expectOneStoryPerDomain(expected: Record<ProbeDomain, DomainView>): Promise<void> {
    const { detail, project } = await readSurfaces();
    const archive = await readArchive();

    for (const domain of DOMAINS) {
      const file = await readFile(domain);
      const result = detail.results.find(({ auditPrompt }) => auditPrompt.domain === domain);
      const views = {
        run: viewInRun(detail, domain),
        project: viewInProject(project, domain),
        file: viewInFile(file?.markdown ?? ""),
        archive: viewInFile(archive[file?.name ?? ""] ?? ""),
      };
      expect(views, domain).toEqual(everywhere(views, expected[domain]));
      // The result itself holds the grade of its audit. The grading scale stores no
      // score, so this one is null on every result and readers show the live score.
      if (result) {
        expect(result, domain).toMatchObject({
          domainFailed: !expected[domain].audited,
          grade: expected[domain].grade,
          score: null,
        });
      }
    }
  }

  /** One result per domain, with the parts that say how its audit ended. */
  function storedResults() {
    return dbClient.auditResult.findMany({
      where: { auditRunId: run.runId, deletedAt: null },
      select: {
        id: true,
        grade: true,
        gradeRefined: true,
        findingsCompleteAt: true,
        markdownRaw: true,
        auditPrompt: { select: { domain: true } },
      },
      orderBy: { auditPrompt: { domain: "asc" } },
    });
  }

  const PARTIAL_COVERAGE: RunCoverage = {
    basis: "plan",
    planned: 4,
    evaluated: 2,
    notEvaluated: [
      { domain: INTERRUPTED, outcome: "FAILED" },
      { domain: NOT_STORED, outcome: "MISSING" },
    ],
    complete: false,
  };
  const NOT_AUDITED: DomainView = {
    audited: false,
    grade: null,
    score: null,
    cleanupEffort: null,
    counts: emptySeverityCount(),
  };
  const GRADED_WITH_FINDINGS: DomainView = {
    audited: true,
    grade: "D",
    score: 65,
    cleanupEffort: "M",
    counts: { ...emptySeverityCount(), HIGH: 1, MEDIUM: 2 },
  };
  const GRADED_CLEAN: DomainView = {
    audited: true,
    grade: "A",
    score: 95,
    cleanupEffort: "XS",
    counts: emptySeverityCount(),
  };

  it("stores two certified results, one failure note and no row for the refused domain", async () => {
    const results = await storedResults();

    expect(results.map(({ auditPrompt }) => auditPrompt.domain).sort()).toEqual([CLEAN, INTERRUPTED, WITH_FINDINGS].sort());
    const byDomain = Object.fromEntries(results.map((result) => [result.auditPrompt.domain, result]));
    expect(byDomain[WITH_FINDINGS]).toMatchObject({ gradeRefined: "D", findingsCompleteAt: expect.any(Date) });
    expect(byDomain[CLEAN]).toMatchObject({ gradeRefined: "A", findingsCompleteAt: expect.any(Date) });
    expect(byDomain[INTERRUPTED]).toMatchObject({ grade: null, gradeRefined: null, findingsCompleteAt: null });
    expect(byDomain[INTERRUPTED].markdownRaw).toBe(
      `# ${INTERRUPTED} Audit Failed\n\nError: The engine stopped before it finished the report. Nothing from this answer was saved.`,
    );
    expect(mocks.database.refusedWrites).toBe(2);
    expect(mocks.log.error).toHaveBeenCalledWith("[AuditRunner] Domain operation rejected", {
      auditRunId: run.runId,
      domain: NOT_STORED,
      error: "Synthetic database outage",
    });
  });

  it("completes the run with no overall grade and says why", async () => {
    const stored = await dbClient.auditRun.findUniqueOrThrow({
      where: { id: run.runId },
      include: { refinementRun: { select: { status: true } } },
    });

    expect(stored).toMatchObject({
      status: "COMPLETED",
      failedPhase: null,
      phasePlan: [[...DOMAINS]],
      overallGrade: null,
      overallGradeRefined: null,
      overallCleanupEffort: null,
      errorMessage: "2/4 domains completed successfully",
      completedAt: expect.any(Date),
      refinementRun: { status: "COMPLETED" },
    });
    expect(await computeRunOverallGrade(dbClient, run.runId)).toEqual({
      coverage: PARTIAL_COVERAGE,
      overallGradeRefined: null,
      overallCleanupEffort: null,
    });
  });

  it("calls the engine once per domain and puts each paid call on the ledger", async () => {
    expect(auditedDomains()).toEqual([...DOMAINS]);
    expect(mocks.sendPromptViaCli).not.toHaveBeenCalled();

    const ledger = await auditLedger(run.runId);
    expect(ledger).toHaveLength(4);
    expect(ledger).toEqual(
      expect.arrayContaining([
        { result: CLEAN, metadata: null },
        { result: WITH_FINDINGS, metadata: null },
        {
          result: null,
          metadata: { lostWork: true, reason: "integrity:answer_interrupted", domain: INTERRUPTED },
        },
        { result: null, metadata: { lostWork: true, reason: "persist_failed", domain: NOT_STORED } },
      ]),
    );
  });

  it("gives the same coverage and no overall grade, score or effort on every JSON surface", async () => {
    const surfaces = await readSurfaces();

    expect(coverages(surfaces)).toEqual(everywhere(coverages(surfaces), PARTIAL_COVERAGE));
    expect(overallGrades(surfaces)).toEqual(everywhere(overallGrades(surfaces), null));
    expect(overallScores(surfaces)).toEqual(everywhere(overallScores(surfaces), null));
    expect(overallEfforts(surfaces)).toEqual(everywhere(overallEfforts(surfaces), null));
    expect(surfaces.detail).toMatchObject({ status: "COMPLETED", expectedDomainCount: 4 });
    expect(surfaces.status.errorMessage).toBe("2/4 domains completed successfully");
    expect(surfaces.detail.errorMessage).toBe(surfaces.status.errorMessage);
    expect(surfaces.project.latestCompletedRunId).toBe(run.runId);
    expect(surfaces.project.auditRuns).toMatchObject([{ id: run.runId, partial: true }]);
  });

  it("keeps the findings of a partial run and counts them the same way everywhere", async () => {
    const { detail, project, listed, listedRun, exported } = await readSurfaces();

    const counts = {
      run: detail.liveGrade.overall.counts,
      project: project.liveGrade?.counts,
      projectsList: listed.severityCounts,
      exportDialog: exported,
    };
    expect(counts).toEqual(everywhere(counts, GRADED_WITH_FINDINGS.counts));
    expect([listed.findingCount, listedRun.findingCount]).toEqual([3, 3]);
    expect(project.latestScores.reduce((sum, { findingsCount }) => sum + findingsCount, 0)).toBe(3);
  });

  it("counts the findings of a result at the severity of the reviewer, like its live grade", async () => {
    const { detail } = await readSurfaces();

    const counts = Object.fromEntries(
      detail.results.map(({ auditPrompt, severityCounts }) => [auditPrompt.domain, severityCounts]),
    );
    const live = Object.fromEntries(
      detail.results.map(({ id, auditPrompt }) => [auditPrompt.domain, detail.liveGrade.domains[id].counts]),
    );
    expect(counts).toEqual(live);
  });

  it("tells the same story of each domain in the run, the project, its file and the archive", async () => {
    await expectOneStoryPerDomain({
      [WITH_FINDINGS]: GRADED_WITH_FINDINGS,
      [CLEAN]: GRADED_CLEAN,
      [INTERRUPTED]: NOT_AUDITED,
      [NOT_STORED]: NOT_AUDITED,
    });
  });

  it("names the same outcome and the same reason for a domain that was not audited", async () => {
    const { detail, project } = await readSurfaces();
    const files = await readFiles();

    for (const domain of [INTERRUPTED, NOT_STORED] as const) {
      const outcome = outcomeOf(detail.coverage, domain);
      if (outcome === "EVALUATED") throw new Error(`${domain} must not be evaluated`);
      const failureReason =
        detail.results.find(({ auditPrompt }) => auditPrompt.domain === domain)?.failureReason ?? null;

      expect(project.latestScores.find((score) => score.domain === domain)?.outcome).toBe(outcome);
      expect(files[domain]).toContain(`\nStatus: Not audited\nReason: ${notAuditedReason(outcome, failureReason)}\n`);
      expect(files[domain]).not.toMatch(/^Grade:|^Cleanup effort:|No active findings/m);
    }
    for (const domain of DOMAINS) {
      expect(files[domain]).toContain(
        `\nRun coverage: 2 of 4 domains audited. Not audited: ${INTERRUPTED}, ${NOT_STORED}.\n`,
      );
    }
  });

  // The filter of the last two cases matches no finding, and every severity is no filter.
  const FILTERS: [filter: string | undefined, audited: ProbeDomain[]][] = [
    [undefined, [WITH_FINDINGS, CLEAN]],
    ["HIGH", [WITH_FINDINGS]],
    ["MEDIUM", [WITH_FINDINGS]],
    ["CRITICAL,MEDIUM", [WITH_FINDINGS]],
    [severityOrder.join(","), [WITH_FINDINGS, CLEAN]],
    ["CRITICAL", []],
    ["LOW,INFO", []],
  ];

  it.each(FILTERS)("puts the individual files in the archive, with the filter %s", async (filter, audited) => {
    const archive = await readArchive(filter);
    const single: Record<string, string> = {};
    const domains: ProbeDomain[] = [];
    for (const domain of DOMAINS) {
      const file = await readFile(domain, filter);
      if (!file) continue;
      domains.push(domain);
      single[file.name] = file.markdown;
    }

    expect(archive).toEqual(single);
    // The filter never leaves out a domain that was not audited.
    expect(domains).toEqual([...audited, INTERRUPTED, NOT_STORED]);
    // The head of a filtered file still describes the whole domain.
    const unfiltered = await readFiles();
    for (const domain of domains) {
      const file = await readFile(domain, filter);
      expect(viewInFile(file?.markdown ?? ""), domain).toEqual(viewInFile(unfiltered[domain]));
    }
  });

  it("filters on the severity of the reviewer", async () => {
    const high = await readFile(WITH_FINDINGS, "HIGH");
    const medium = await readFile(WITH_FINDINGS, "MEDIUM");

    expect(high?.markdown).toContain(H_02.title);
    expect(high?.markdown).not.toContain(LOWERED_TO_MEDIUM);
    expect(medium?.markdown).toContain(LOWERED_TO_MEDIUM);
    expect(medium?.markdown).toContain(M_01.title);
    expect(medium?.markdown).not.toContain(H_02.title);
  });

  it("sends one e-mail with the coverage in the place of the grade", async () => {
    const { detail } = await readSurfaces();
    const { user, slug, name } = await dbClient.project.findUniqueOrThrow({
      where: { id: run.projectId },
      select: { slug: true, name: true, user: { select: { email: true } } },
    });
    const { slug: runSlug } = await dbClient.auditRun.findUniqueOrThrow({
      where: { id: run.runId },
      select: { slug: true },
    });

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const mail = JSON.parse(mocks.fetch.mock.calls[0][1].body) as Record<"subject" | "text" | "html", string>;
    const message = coverageMessage(detail.coverage);

    expect(mail).toMatchObject({ to: user.email, subject: `${name} — audit run #1 done · partial audit` });
    expect(message).toBe("Partial audit · 2 of 4 domains audited. Performance failed. DevOps has no result.");
    expect(mail.text).toBe(
      `${name} audit run #1 is done. ${message} Open it: ${APP_URL}/projects/${slug}/runs/${runSlug}`,
    );
    expect(mail.html).toContain(`Run #1 finished. ${message}`);
    expect(mail.html).not.toMatch(/grade|\/100/i);
  });

  it("compares with an earlier run by the outcome of each domain", async () => {
    const at = new Date("2026-12-01T10:00:00.000Z");
    const earlier = await dbClient.auditRun.create({
      data: {
        projectId: run.projectId,
        slug: "2026-12-01",
        status: "COMPLETED",
        createdAt: at,
        completedAt: at,
        phasePlan: [[WITH_FINDINGS]],
        overallGradeRefined: "A",
        results: {
          create: {
            auditPromptId: run.promptIds[DOMAINS.indexOf(WITH_FINDINGS)],
            promptVersion: 1,
            markdownRaw: "report",
            gradeRefined: "A",
            findingsCompleteAt: at,
          },
        },
      },
      select: { id: true },
    });
    try {
      const comparison = await body<{
        currentRun: { overallGrade: string | null; coverage: RunCoverage };
        previousRun: { overallGrade: string | null };
        gradeChanges: { domain: AuditDomain }[];
      }>(
        await getComparison(request(`/api/runs/${run.runId}/compare/${earlier.id}`), {
          params: Promise.resolve({ id: run.runId, previousId: earlier.id }),
        }),
      );

      expect(comparison.currentRun).toMatchObject({ overallGrade: null, coverage: PARTIAL_COVERAGE });
      expect(comparison.previousRun.overallGrade).toBe("A");
      expect(comparison.gradeChanges).toHaveLength(4);
      expect(comparison.gradeChanges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ domain: WITH_FINDINGS, currentOutcome: "EVALUATED", previousOutcome: "EVALUATED", currentGrade: "D", previousGrade: "A" }),
          expect.objectContaining({ domain: CLEAN, currentOutcome: "EVALUATED", previousOutcome: null, currentGrade: "A" }),
          expect.objectContaining({ domain: INTERRUPTED, currentOutcome: "FAILED", previousOutcome: null, currentGrade: null, currentScore: null }),
          expect.objectContaining({ domain: NOT_STORED, currentOutcome: "MISSING", previousOutcome: null, currentGrade: null, currentScore: null }),
        ]),
      );
    } finally {
      await dbClient.auditRun.delete({ where: { id: earlier.id } });
    }
  });

  describe("for a caller who does not own the run", () => {
    const ROUTES: [route: string, call: () => Promise<Response>][] = [
      ["GET /api/runs/[id]", () => getRun(request("/api/runs/x"), context(run.runId))],
      ["GET /api/runs/[id]/status", () => getStatus(request("/api/runs/x/status"), context(run.runId))],
      ["GET /api/runs/[id]/export", () => exportRun(request("/api/runs/x/export"), context(run.runId))],
      ...DOMAINS.map((domain): [string, () => Promise<Response>] => [
        `GET /api/runs/[id]/export?domain=${domain}`,
        () => exportRun(request(`/api/runs/x/export?domain=${domain}`), context(run.runId)),
      ]),
      [
        "GET /api/runs/[id]/export/severity-counts",
        () => getSeverityCounts(request("/api/runs/x/export/severity-counts"), context(run.runId)),
      ],
      [
        "GET /api/runs/[id]/compare/[previousId]",
        () =>
          getComparison(request("/api/runs/x/compare/x"), {
            params: Promise.resolve({ id: run.runId, previousId: run.runId }),
          }),
      ],
      ["GET /api/projects/[id]", () => getProject(request("/api/projects/x"), context(run.projectId))],
      ["GET /api/projects/[id]/runs", () => listRuns(request("/api/projects/x/runs"), context(run.projectId))],
    ];

    afterAll(() => signIn(run.userId));

    it.each(ROUTES)("%s answers 404 to another account and 401 without a session", async (_route, call) => {
      signIn(otherUserId ?? null);
      expect((await call()).status).toBe(404);

      signIn(null);
      expect((await call()).status).toBe(401);
    });

    it("GET /api/projects lists nothing to another account and answers 401 without a session", async () => {
      signIn(otherUserId ?? null);
      expect(await body(await listProjects(request("/api/projects")))).toMatchObject({
        data: [],
        pagination: { total: 0 },
      });

      signIn(null);
      expect((await listProjects(request("/api/projects"))).status).toBe(401);
    });
  });

  describe("after a re-audit of the two domains without a result", () => {
    let resultsBefore: Awaited<ReturnType<typeof storedResults>>;
    let usageBefore: string[];
    let halfway: Surfaces;

    const reaudit = (domain: ProbeDomain) =>
      processJob({ auditRunId: run.runId, singleDomain: domain, engine: "claude_api" });

    beforeAll(async () => {
      signIn(run.userId);
      resultsBefore = await storedResults();
      usageBefore = (
        await dbClient.apiUsage.findMany({ where: { auditRunId: run.runId }, select: { id: true } })
      ).map(({ id }) => id);
      mocks.sendPrompt.mockClear();

      answers[INTERRUPTED] = answer(PERFORMANCE_REPORT);
      await reaudit(INTERRUPTED);
      halfway = await readSurfaces();
      await reaudit(NOT_STORED);
    }, JOB_TIMEOUT_MS);

    it("keeps the run partial while one domain is left", () => {
      const coverage: RunCoverage = {
        ...PARTIAL_COVERAGE,
        evaluated: 3,
        notEvaluated: [{ domain: NOT_STORED, outcome: "MISSING" }],
      };

      expect(coverages(halfway)).toEqual(everywhere(coverages(halfway), coverage));
      expect(overallGrades(halfway)).toEqual(everywhere(overallGrades(halfway), null));
      expect(halfway.status.errorMessage).toBe("3/4 domains completed successfully");
    });

    it("completes the coverage and shows one overall grade, score and effort everywhere", async () => {
      const surfaces = await readSurfaces();

      expect(coverages(surfaces)).toEqual(
        everywhere(coverages(surfaces), { basis: "plan", planned: 4, evaluated: 4, notEvaluated: [], complete: true }),
      );
      // The worst domain gives the letter. The score is the mean of 65, 95, 85 and 95.
      expect(overallGrades(surfaces)).toEqual(everywhere(overallGrades(surfaces), "D"));
      expect(overallScores(surfaces)).toEqual(everywhere(overallScores(surfaces), 85));
      expect(overallEfforts(surfaces)).toEqual(everywhere(overallEfforts(surfaces), "S"));
      expect(surfaces.project.auditRuns).toMatchObject([{ id: run.runId, partial: false }]);
      expect([surfaces.detail.errorMessage, surfaces.status.errorMessage]).toEqual([null, null]);
      expect(total(surfaces.detail.liveGrade.overall.counts)).toBe(surfaces.listed.findingCount);

      expect(await dbClient.auditRun.findUniqueOrThrow({ where: { id: run.runId } })).toMatchObject({
        status: "COMPLETED",
        overallGradeRefined: "D",
        overallCleanupEffort: "S",
        errorMessage: null,
      });
    });

    it("tells the same story of the four audited domains", async () => {
      await expectOneStoryPerDomain({
        [WITH_FINDINGS]: GRADED_WITH_FINDINGS,
        [CLEAN]: GRADED_CLEAN,
        [INTERRUPTED]: {
          audited: true,
          grade: "B",
          score: 85,
          cleanupEffort: "XS",
          counts: { ...emptySeverityCount(), LOW: 1 },
        },
        [NOT_STORED]: GRADED_CLEAN,
      });

      const files = Object.values(await readArchive());
      expect(files).toHaveLength(4);
      for (const file of files) expect(file).not.toMatch(/^Run coverage:|^Status:/m);
      expect(await readArchive("CRITICAL")).toEqual({});
    });

    it("does not audit a valid domain again and bills no call for it", async () => {
      expect(auditedDomains()).toEqual([INTERRUPTED, NOT_STORED]);

      const added = await dbClient.apiUsage.findMany({
        where: { auditRunId: run.runId, id: { notIn: usageBefore } },
        select: { kind: true, auditResult: { select: { auditPrompt: { select: { domain: true } } } } },
      });
      expect(added.map(({ kind, auditResult }) => [kind, auditResult?.auditPrompt.domain]).sort()).toEqual(
        [["AUDIT", INTERRUPTED], ["AUDIT", NOT_STORED]].sort(),
      );

      const valid = (results: typeof resultsBefore) =>
        results.filter(({ auditPrompt }) => auditPrompt.domain === WITH_FINDINGS || auditPrompt.domain === CLEAN);
      expect(valid(resultsBefore)).toHaveLength(2);
      expect(valid(await storedResults())).toEqual(valid(resultsBefore));
    });

    it("sends no second e-mail and calls no real provider", () => {
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
      expect(mocks.sendPromptViaCli).not.toHaveBeenCalled();
    });
  });
});
