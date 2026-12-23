import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditJobData } from "@/lib/queue/audit-queue";
import { dbClient } from "../setup";
import { auditLedger, seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// The re-audit of one domain from end to end, with an answer that the import
// rejects (ADR-47): the reservation that the route takes, the processor of the
// worker, the real `runSingleDomain`, PostgreSQL and Redis. The domain page reads
// the failure from the reservation, so the fixed public text must get there, and
// the old report must stay. Only the engine and the quality calls are simulated.

const mocks = vi.hoisted(() => ({
  sendPromptViaCli: vi.fn(),
  sendQualityPrompt: vi.fn(),
  fetch: vi.fn((): never => {
    throw new Error("A test must not use the network");
  }),
}));

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mocks.sendPromptViaCli(...args),
}));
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
vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: async () => ({ skipped: true }),
  sendRunFailedEmail: async () => ({ skipped: true }),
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
  Job: class Job {},
  DelayedError: class extends Error {},
}));

import type { AnswerCompletion } from "@/lib/audit/answer-integrity";
import { acquireAuditOneLock, readAuditOneLockStrict } from "@/lib/audit/audit-one-lock";
import { startAuditWorker, stopAuditWorker } from "@/lib/queue/audit-worker";
import { closeRedisConnection, getRedisConnection } from "@/lib/queue/client";
import { signJobData } from "@/lib/queue/signing";

// The dev Redis of docker compose (docker-compose.override.yml): no password.
const REDIS_URL = "redis://127.0.0.1:6382";

const DOMAIN = "ACCESSIBILITY";
const COMPLETE: AnswerCompletion = { state: "complete" };

// Each title shares a word with line 1 of the seeded file, so the evidence rules
// keep the finding. No finding is severe enough for the reviewer.
const M_01 = { ref: "M-01", title: "Export heading skips a level", file: "src/api.ts", line: 1 };
const L_01 = { ref: "L-01", title: "Export input hides its hint", file: "src/api.ts", line: 1 };
const L_02 = { ref: "L-02", title: "Export link has a vague name", file: "src/api.ts", line: 1 };

interface Answer {
  content: string;
  completion: AnswerCompletion;
}

const FIRST_REPORT: Answer = {
  content: syntheticReport({ domain: DOMAIN, findings: [M_01, L_01] }),
  completion: COMPLETE,
};
const NEXT_REPORT: Answer = {
  content: syntheticReport({ domain: DOMAIN, findings: [L_02] }),
  completion: COMPLETE,
};
// A full report. Only the signal of the engine says that it is cut.
const CUT_REPORT: Answer = {
  content: NEXT_REPORT.content,
  completion: { state: "interrupted", reason: "max_turns" },
};
const UNREADABLE_REPORT: Answer = {
  content: syntheticReport({
    domain: DOMAIN,
    findings: [{ ...M_01, body: "The heading is here:\n```tsx\n<h4 />" }, L_02],
  }),
  completion: COMPLETE,
};

const USAGE = {
  model: "claude-sonnet-4-6",
  inputTokens: 100,
  outputTokens: 20,
  tokensUsed: 120,
  durationMs: 1,
};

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

/** The job of the re-audit, with the reservation that the route takes first. */
async function reaudit(run: SeededAuditRun, answer: Answer): Promise<void> {
  const token = await acquireAuditOneLock(run.projectId, {
    domain: DOMAIN,
    userId: run.userId,
    runId: run.runId,
  });
  if (!token) throw new Error("Another re-audit holds the project");
  mocks.sendPromptViaCli.mockResolvedValueOnce({ ...USAGE, ...answer });
  await processJob({
    auditRunId: run.runId,
    singleDomain: DOMAIN,
    engine: "claude_cli",
    auditOneLockToken: token,
    auditOneUserId: run.userId,
  });
}

/**
 * Every row of the report, the deleted ones too. The heartbeat of a re-audit
 * moves the two clocks of the run, so they stay out.
 */
function storedReport(auditRunId: string) {
  return dbClient.auditRun.findUniqueOrThrow({
    where: { id: auditRunId },
    omit: { updatedAt: true, lastProgressAt: true },
    include: {
      results: { include: { findings: { orderBy: { id: "asc" } } }, orderBy: { createdAt: "asc" } },
      refinementRun: true,
      domainMatches: true,
    },
  });
}

const billed = { result: DOMAIN, metadata: null };
const rejected = (reason: string) => ({
  result: null,
  metadata: { lostWork: true, reason: `integrity:${reason}`, domain: DOMAIN },
});

// Each case runs an audit job and one or two re-audits with the real locks. On a
// loaded machine that can pass the default timeouts.
const JOB_TIMEOUT_MS = 60_000;

describe("re-audit job with a rejected answer (real DB and Redis)", { timeout: JOB_TIMEOUT_MS }, () => {
  let run: SeededAuditRun;
  let previousRedisUrl: string | undefined;

  beforeAll(() => {
    // The shared connection reads its URL on first use.
    previousRedisUrl = process.env.REDIS_URL;
    process.env.REDIS_URL = REDIS_URL;
    vi.stubGlobal("fetch", mocks.fetch);
  });

  beforeEach(async () => {
    // The match with the old findings pairs nothing.
    mocks.sendQualityPrompt.mockReset().mockResolvedValue({
      response: { ...USAGE, content: '{"pairs":[]}' },
      viaCli: true,
    });
    mocks.sendPromptViaCli.mockReset().mockResolvedValueOnce({ ...USAGE, ...FIRST_REPORT });
    run = await seedAuditRun([DOMAIN]);
    // The launch of a run stores who pays. Without it, a re-audit fills it in.
    await dbClient.auditRun.update({ where: { id: run.runId }, data: { keySource: "managed" } });
    // The report that the user reads before the re-audit.
    await processJob({ auditRunId: run.runId });
    mocks.sendPromptViaCli.mockClear();
  }, JOB_TIMEOUT_MS);

  afterEach(async () => {
    await getRedisConnection().del(`audit-one:lock:${run.projectId}`);
    await run.cleanup();
  });

  afterAll(async () => {
    await stopAuditWorker();
    await closeRedisConnection(1_000);
    vi.unstubAllGlobals();
    if (previousRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = previousRedisUrl;
  });

  it.each<[string, Answer, string, string]>([
    [
      "stops at the turn limit",
      CUT_REPORT,
      "answer_interrupted",
      "The engine stopped before it finished the report. Nothing from this answer was saved.",
    ],
    [
      "holds a finding that the import cannot read",
      UNREADABLE_REPORT,
      "findings_lost",
      "The report holds findings that the import could not read. Nothing from this answer was saved.",
    ],
  ])("tells the domain page why, and keeps the old report, when the answer %s", async (_label, answer, reason, text) => {
    const before = await storedReport(run.runId);
    expect(before).toMatchObject({
      status: "COMPLETED",
      results: [{ findingsCompleteAt: expect.any(Date), findings: [{}, {}] }],
    });

    await expect(reaudit(run, answer)).rejects.toMatchObject({ name: "AnswerIntegrityError", reason });

    expect(await readAuditOneLockStrict(run.projectId)).toMatchObject({
      status: "failed",
      domain: DOMAIN,
      runId: run.runId,
      error: text,
      failedAt: expect.any(Number),
    });
    expect(await storedReport(run.runId)).toEqual(before);
    expect(mocks.sendPromptViaCli).toHaveBeenCalledTimes(1);
    expect(await auditLedger(run.runId)).toEqual([rejected(reason), billed]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("lets the next re-audit replace the report and clears the failure", async () => {
    const { results: [old] } = await storedReport(run.runId);
    await expect(reaudit(run, CUT_REPORT)).rejects.toMatchObject({ reason: "answer_interrupted" });

    await reaudit(run, NEXT_REPORT);

    expect(await readAuditOneLockStrict(run.projectId)).toEqual({ status: "idle" });
    const report = await storedReport(run.runId);
    expect(report.status).toBe("COMPLETED");
    expect(report.results).toMatchObject([
      { id: old.id, deletedAt: expect.any(Date) },
      {
        deletedAt: null,
        findingsCompleteAt: expect.any(Date),
        findings: [{ findingRef: "L-02", title: L_02.title, deletedAt: null }],
      },
    ]);
    // The first report, the rejected answer and the new report: one row for each paid call.
    expect(await auditLedger(run.runId)).toEqual([rejected("answer_interrupted"), billed, billed]);
  });
});
