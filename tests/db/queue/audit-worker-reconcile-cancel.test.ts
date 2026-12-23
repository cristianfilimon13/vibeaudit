import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditJobData } from "@/lib/queue/audit-queue";
import { signJobData } from "@/lib/queue/signing";
import { stopAuditWorker } from "@/lib/queue/audit-worker";
import { dbClient } from "../setup";

// The audit worker and the cross-run reconcile together, on the real test DB.
// The worker hands its one cancel signal to `reconcileCrossRun`, and the
// reconcile transaction refuses to commit on a run that is no longer open to
// writes. Each side has its own suite against a mock of the other; here only
// the quality-LLM transport, the queue and the audit/refinement steps before
// reconcile are mocked. The tests run in autocommit mode (not withTx):
// reconcile opens its own transaction, and its rollback is what is under test.

const dbState = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) throw new Error("Real-DB test client is not set");
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_ONE_LOCK_TTL_MS: 900_000,
    AUDIT_QUALITY_MODEL: "claude-sonnet-4-6",
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_RESCAN_BUDGET_USD: 0.5,
    QUEUE_SIGNING_ENFORCE: false,
    QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  }),
}));

vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
vi.mock("@/lib/audit/claude-client", () => ({ sendPrompt: vi.fn() }));

// The steps before reconcile: the audit reaches PARSING, the refinement ends.
const mockRunAudit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/runner", () => ({
  runAudit: (...args: unknown[]) => mockRunAudit(...args),
  runSingleDomain: vi.fn(),
}));
vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: vi.fn().mockResolvedValue({ status: "COMPLETED" }),
}));

// This fixture has no working tree. Keep the checkout available so these
// tests reach the semantic call and exercise cancellation inside it.
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => true }));

// The quality-LLM transport: reconcile's semantic match calls it. No live call.
const mockSendQualityPrompt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mockSendQualityPrompt(...args),
}));

// The semantic-match cache lives in Redis.
vi.mock("@/lib/audit/lineage/match-cache", () => ({
  getMatchCacheKey: () => "match-cache-key",
  readMatchCache: vi.fn().mockResolvedValue(null),
  writeMatchCache: vi.fn().mockResolvedValue(undefined),
}));

// The job's cancel watcher. The test aborts it the way the poller would once it
// reads CANCELED from the database.
const cancellation = vi.hoisted(() => ({
  controller: new AbortController(),
  stop: vi.fn(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: vi.fn(async () => ({
    signal: cancellation.controller.signal,
    stop: cancellation.stop,
  })),
}));

vi.mock("@/lib/queue/run-lock", () => ({
  acquireRunLock: vi.fn(async () => ({
    held: true,
    release: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(() => ({})),
}));

const mockSendRunCompleteEmail = vi.hoisted(() => vi.fn());
const mockSendRunFailedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: (...args: unknown[]) => mockSendRunCompleteEmail(...args),
  sendRunFailedEmail: (...args: unknown[]) => mockSendRunFailedEmail(...args),
}));

type CapturedJob = {
  id: string;
  name: string;
  queueName: string;
  data: ReturnType<typeof signJobData<AuditJobData>>;
};
type CapturedProcessor = (job: CapturedJob) => Promise<void>;

const workerState = vi.hoisted(() => ({
  processor: null as CapturedProcessor | null,
}));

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
}));

type Seeded = {
  userId: string;
  promptId: string;
  projectId: string;
  runId: string;
  freshFindingId: string;
  prevFindingId: string;
};

const seeded: Seeded[] = [];

beforeAll(() => {
  dbState.client = dbClient;
});

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  cancellation.controller = new AbortController();
  mockRunAudit.mockImplementation(async (auditRunId: string) => {
    await dbClient.auditRun.updateMany({
      where: { id: auditRunId, status: "PENDING" },
      data: { status: "RUNNING", startedAt: new Date() },
    });
    await dbClient.auditRun.updateMany({
      where: { id: auditRunId, status: "RUNNING" },
      data: { status: "PARSING" },
    });
  });
  mockSendRunCompleteEmail.mockResolvedValue({ skipped: false });
  mockSendRunFailedEmail.mockResolvedValue({ skipped: false });
});

afterEach(async () => {
  for (const row of seeded.splice(0)) {
    // Cascades project → runs → results → findings, lineages and usage rows.
    await dbClient.user.deleteMany({ where: { id: row.userId } });
    await dbClient.auditPrompt.deleteMany({ where: { id: row.promptId } });
  }
  await stopAuditWorker();
});

/**
 * A comparative run on the CLI engine: the previous COMPLETED run has one open
 * finding, the new run reports the same problem under another title and path.
 * The deterministic key misses, so reconcile asks the semantic match.
 */
async function seedComparativeRun(): Promise<Seeded> {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({
    data: { email: `reconcile-cancel-${suffix}@example.com` },
  });
  const project = await dbClient.project.create({
    data: {
      userId: user.id,
      name: `Reconcile cancel ${suffix}`,
      slug: `reconcile-cancel-${suffix}`,
      repoPath: "/tmp/vibeaudit-reconcile-cancel",
    },
  });
  const prompt = await dbClient.auditPrompt.create({
    data: {
      domain: "SECURITY",
      version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Security",
      content: "Audit security",
    },
  });

  const previousRun = await dbClient.auditRun.create({
    data: {
      projectId: project.id,
      slug: `reconcile-prev-${suffix}`,
      status: "COMPLETED",
      engine: "claude_cli",
      completedAt: new Date(Date.now() - 60_000),
    },
  });
  const previousResult = await dbClient.auditResult.create({
    data: {
      auditRunId: previousRun.id,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: "## Grade: C",
      grade: "C",
    },
  });
  const prevFinding = await dbClient.finding.create({
    data: {
      auditResultId: previousResult.id,
      severity: "HIGH",
      category: "Security",
      title: "SQL injection in the login query",
      description: "The login query concatenates the email into SQL.",
      filePath: "src/auth/login.ts",
      lineNumber: 12,
      fingerprint: `reconcile-prev-${suffix}`,
    },
  });

  const run = await dbClient.auditRun.create({
    data: {
      projectId: project.id,
      slug: `reconcile-run-${suffix}`,
      status: "PENDING",
      engine: "claude_cli",
      previousRunId: previousRun.id,
    },
  });
  const result = await dbClient.auditResult.create({
    data: {
      auditRunId: run.id,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: "## Grade: C",
      grade: "C",
    },
  });
  const freshFinding = await dbClient.finding.create({
    data: {
      auditResultId: result.id,
      severity: "HIGH",
      category: "Security",
      title: "Unparameterized SQL built from user input",
      description: "The sign-in handler builds SQL from the request body.",
      filePath: "src/auth/sign-in-handler.ts",
      lineNumber: 30,
      fingerprint: `reconcile-fresh-${suffix}`,
    },
  });

  const row = {
    userId: user.id,
    promptId: prompt.id,
    projectId: project.id,
    runId: run.id,
    freshFindingId: freshFinding.id,
    prevFindingId: prevFinding.id,
  };
  seeded.push(row);
  return row;
}

/** What the cancel route writes. */
async function cancelRun(auditRunId: string, userId: string): Promise<void> {
  await dbClient.auditRun.update({
    where: { id: auditRunId },
    data: {
      status: "CANCELED",
      canceledAt: new Date(),
      canceledBy: userId,
      errorMessage: "Canceled by user",
      completedAt: new Date(),
    },
  });
}

function qualityResponse(content: string) {
  return {
    response: {
      content,
      tokensUsed: 120,
      durationMs: 50,
      inputTokens: 100,
      outputTokens: 20,
      model: "claude-sonnet-4-6",
    },
    viaCli: true,
  };
}

async function processJob(data: AuditJobData): Promise<void> {
  const { startAuditWorker } = await import("@/lib/queue/audit-worker");
  startAuditWorker();
  if (!workerState.processor) throw new Error("Audit worker processor was not captured");
  await workerState.processor({
    id: "job-1",
    name: "audit-run",
    queueName: "audit-runs",
    data: signJobData("audit-runs", "audit-run", data),
  });
}

/** The state reconcile would have written, read back from the database. */
async function reconcileState(row: Seeded) {
  const run = await dbClient.auditRun.findUniqueOrThrow({
    where: { id: row.runId },
    select: {
      status: true,
      failedPhase: true,
      errorMessage: true,
      reconciledAt: true,
      comparisonSummary: true,
    },
  });
  const runFindings = await dbClient.finding.findMany({
    where: { auditResult: { auditRunId: row.runId } },
    select: { id: true, visibleInReport: true, lineageStatus: true, lineageId: true },
  });
  const lineages = await dbClient.findingLineage.count({ where: { projectId: row.projectId } });
  return { run, runFindings, lineages };
}

describe("a comparative run canceled during reconcile, worker and reconcile together", () => {
  it("a cancel during the semantic match call stops reconcile: the call got the job's signal, nothing is written", async () => {
    const row = await seedComparativeRun();
    // The user presses stop while the match call is in flight: the cancel route
    // writes CANCELED, the watcher aborts, and the CLI rejects with its own error.
    mockSendQualityPrompt.mockImplementationOnce(async () => {
      await cancelRun(row.runId, row.userId);
      cancellation.controller.abort();
      throw new Error("Request was aborted.");
    });

    await expect(processJob({ auditRunId: row.runId })).resolves.toBeUndefined();

    // The worker's one signal reached the transport through reconcile.
    expect(mockSendQualityPrompt).toHaveBeenCalledTimes(1);
    expect(mockSendQualityPrompt.mock.calls[0][2]).toMatchObject({
      signal: cancellation.controller.signal,
    });

    const state = await reconcileState(row);
    expect(state.run).toMatchObject({
      status: "CANCELED",
      failedPhase: null,
      errorMessage: "Canceled by user",
      reconciledAt: null,
      comparisonSummary: null,
    });
    // No carried-over copy, no lineage, the fresh finding as the audit wrote it.
    expect(state.runFindings).toEqual([
      { id: row.freshFindingId, visibleInReport: true, lineageStatus: null, lineageId: null },
    ]);
    expect(state.lineages).toBe(0);
    expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
    expect(mockSendRunCompleteEmail).not.toHaveBeenCalled();
  });

  it("a cancel the watcher has not seen yet rolls the reconcile transaction back on the database", async () => {
    const row = await seedComparativeRun();
    // The cancel route commits CANCELED while the match call runs, but the
    // watcher polls every 15 s and has not aborted yet. The match succeeds, so
    // reconcile plans a carry-over and opens its transaction on a closed run.
    mockSendQualityPrompt.mockImplementationOnce(async () => {
      await cancelRun(row.runId, row.userId);
      return qualityResponse(JSON.stringify({ matchedId: row.prevFindingId }));
    });

    await expect(processJob({ auditRunId: row.runId })).resolves.toBeUndefined();

    expect(mockSendQualityPrompt).toHaveBeenCalledTimes(1);
    expect(cancellation.controller.signal.aborted).toBe(false);

    const state = await reconcileState(row);
    expect(state.run).toMatchObject({
      status: "CANCELED",
      failedPhase: null,
      errorMessage: "Canceled by user",
      reconciledAt: null,
      comparisonSummary: null,
    });
    // The plan hid the fresh duplicate and copied the previous finding forward
    // inside the transaction; the rollback undid both.
    expect(state.runFindings).toEqual([
      { id: row.freshFindingId, visibleInReport: true, lineageStatus: null, lineageId: null },
    ]);
    expect(state.lineages).toBe(0);
    expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
    expect(mockSendRunCompleteEmail).not.toHaveBeenCalled();
  });

  it("without a cancel the same run reconciles and completes", async () => {
    const row = await seedComparativeRun();
    mockSendQualityPrompt.mockResolvedValueOnce(
      qualityResponse(JSON.stringify({ matchedId: row.prevFindingId })),
    );

    await expect(processJob({ auditRunId: row.runId })).resolves.toBeUndefined();

    const state = await reconcileState(row);
    expect(state.run.status).toBe("COMPLETED");
    expect(state.run.reconciledAt).not.toBeNull();
    // The fresh duplicate is hidden behind the carried-over copy.
    expect(state.runFindings).toHaveLength(2);
    expect(state.runFindings).toContainEqual(
      expect.objectContaining({ id: row.freshFindingId, visibleInReport: false }),
    );
    expect(state.runFindings).toContainEqual(
      expect.objectContaining({ lineageStatus: "CARRIED_OVER", visibleInReport: true }),
    );
    expect(state.lineages).toBe(1);
    expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
  });
});
