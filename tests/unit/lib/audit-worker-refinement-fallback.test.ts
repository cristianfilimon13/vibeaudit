import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditJobData } from "@/lib/queue/audit-queue";
import { signJobData } from "@/lib/queue/signing";
import { startAuditWorker, stopAuditWorker } from "@/lib/queue/audit-worker";

// H-M1: a pre-pipeline refinement failure (refineAuditRun throws before the
// pipeline runs) must log the stack via log.error, not just persist errorMessage
// to auditRefinementRun. This drives the REFINING resume path so the worker calls
// runRefinementWithFallback directly with a throwing refineAuditRun.
// The worker is imported statically (vi.mock calls are hoisted above it): a
// dynamic import inside the test put the module graph's transform inside the
// 5 s test timeout, and on a loaded machine the test timed out.

const logMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

const auditRunFindUnique = vi.hoisted(() => vi.fn());
const refinementUpsert = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({ log: logMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...a: unknown[]) => auditRunFindUnique(...a),
    },
    auditRefinementRun: {
      upsert: (...a: unknown[]) => refinementUpsert(...a),
    },
  },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    QUEUE_SIGNING_ENFORCE: false,
    QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  }),
}));

const mockRefineAuditRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...a: unknown[]) => mockRefineAuditRun(...a),
}));

vi.mock("@/lib/audit/runner", () => ({
  runAudit: vi.fn(),
  runSingleDomain: vi.fn(),
}));

vi.mock("@/lib/audit/lineage/reconcile", () => ({
  reconcileCrossRun: vi.fn(),
}));

// transitionRun returns true so the worker proceeds to COMPLETED after refinement.
const mockTransitionRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/run-transitions", () => ({
  transitionRun: (...a: unknown[]) => mockTransitionRun(...a),
}));

// The job's cancel watcher, driven by the test through its controller.
const cancellation = vi.hoisted(() => ({
  controller: new AbortController(),
  watch: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: (...a: unknown[]) => cancellation.watch(...a),
}));

// Run the heartbeat-wrapped fn directly without timers.
vi.mock("@/lib/audit/run-heartbeat", () => ({
  withAuditRunHeartbeat: (_id: string, fn: () => Promise<unknown>) => fn(),
}));

const mockAcquireRunLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/run-lock", () => ({
  acquireRunLock: (...a: unknown[]) => mockAcquireRunLock(...a),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(() => ({})),
}));

const mockSendRunFailedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: vi.fn().mockResolvedValue({ skipped: false }),
  sendRunFailedEmail: (...a: unknown[]) => mockSendRunFailedEmail(...a),
}));

const workerState = vi.hoisted(() => ({
  processor: null as ((job: unknown) => Promise<void>) | null,
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: (job: unknown) => Promise<void>,
  ) {
    workerState.processor = processor;
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
  Job: class Job {},
}));

async function processJob(data: AuditJobData) {
  startAuditWorker();
  if (!workerState.processor) throw new Error("processor not captured");
  await workerState.processor({
    id: "job-1",
    name: "audit-run",
    queueName: "audit-runs",
    data: signJobData("audit-runs", "audit-run", data),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  // The pre-lock and protected phase reads both see REFINING. Later reads
  // (previousRunId lookup etc) return harmless defaults.
  auditRunFindUnique
    .mockResolvedValueOnce({ status: "REFINING" })
    .mockResolvedValueOnce({ status: "REFINING" })
    .mockResolvedValue({ previousRunId: null });
  refinementUpsert.mockResolvedValue({});
  mockTransitionRun.mockResolvedValue(true);
  mockSendRunFailedEmail.mockResolvedValue({ skipped: false });
  cancellation.controller = new AbortController();
  cancellation.watch.mockImplementation(async () => ({
    signal: cancellation.controller.signal,
    stop: cancellation.stop,
  }));
  mockAcquireRunLock.mockResolvedValue({
    held: true,
    release: vi.fn().mockResolvedValue(undefined),
  });
});

afterEach(async () => {
  await stopAuditWorker();
});

describe("audit worker — pre-pipeline refinement failure (H-M1)", () => {
  it("logs the error stack when refineAuditRun throws before the pipeline", async () => {
    const boom = new Error("backend resolution failed");
    mockRefineAuditRun.mockRejectedValueOnce(boom);

    await processJob({ auditRunId: "run-1" });

    expect(logMock.error).toHaveBeenCalledWith(
      "[Refinement] engine failed (pre-pipeline)",
      expect.objectContaining({
        auditRunId: "run-1",
        error: "backend resolution failed",
        stack: boom.stack,
      }),
    );
    // It still persists the failure to the DB (existing behaviour preserved).
    expect(refinementUpsert).toHaveBeenCalled();
  });
});

describe("audit worker — cancel during REFINING", () => {
  it("writes no FAILED refinement row and sends no failed email when the run is canceled", async () => {
    auditRunFindUnique.mockReset();
    auditRunFindUnique
      .mockResolvedValueOnce({ status: "REFINING" })
      .mockResolvedValueOnce({ status: "REFINING" })
      .mockResolvedValue({ status: "CANCELED", previousRunId: null });
    // The run is CANCELED in the DB, so every transition is refused.
    mockTransitionRun.mockResolvedValue(false);
    mockRefineAuditRun.mockImplementationOnce(async () => {
      cancellation.controller.abort();
      throw new Error("Request was aborted.");
    });

    await processJob({ auditRunId: "run-1" });

    expect(refinementUpsert).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-1", {
      signal: expect.any(AbortSignal),
    });
    expect(logMock.error).not.toHaveBeenCalledWith(
      "[Refinement] engine failed (pre-pipeline)",
      expect.anything(),
    );
    expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
    expect(cancellation.watch).toHaveBeenCalledTimes(1);
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
