import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

const mockRunAudit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/runner", () => ({
  runAudit: (...args: unknown[]) => mockRunAudit(...args),
}));

const mockRefineAuditRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...args: unknown[]) => mockRefineAuditRun(...args),
}));

const mockReconcileCrossRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/lineage/reconcile", () => ({
  reconcileCrossRun: (...args: unknown[]) => mockReconcileCrossRun(...args),
}));

// One cancel watcher per job, driven by the test through its controller.
const cancellation = vi.hoisted(() => ({
  controller: new AbortController(),
  watch: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: (...args: unknown[]) => cancellation.watch(...args),
}));

const mockWithAuditRunHeartbeat = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/run-heartbeat", () => ({
  withAuditRunHeartbeat: (...args: unknown[]) => mockWithAuditRunHeartbeat(...args),
}));

const mockAcquireRunLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/run-lock", () => ({
  acquireRunLock: (...args: unknown[]) => mockAcquireRunLock(...args),
}));

const mockSendRunCompleteEmail = vi.hoisted(() => vi.fn());
const mockSendRunFailedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: (...args: unknown[]) => mockSendRunCompleteEmail(...args),
  sendRunFailedEmail: (...args: unknown[]) => mockSendRunFailedEmail(...args),
}));

type Processor = (job: {
  data: { auditRunId: string; continueRun?: boolean };
}) => Promise<void>;

const workerState = vi.hoisted(() => ({
  processor: null as Processor | null,
  mockOn: vi.fn(),
  mockClose: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: Processor
  ) {
    workerState.processor = processor;
    this.on = workerState.mockOn;
    this.close = workerState.mockClose;
  }),
}));

const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockAuditRefinementRunUpsert = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
      update: (...args: unknown[]) => mockAuditRunUpdate(...args),
      updateMany: (...args: unknown[]) => mockAuditRunUpdateMany(...args),
    },
    auditRefinementRun: {
      upsert: (...args: unknown[]) => mockAuditRefinementRunUpsert(...args),
    },
  },
}));

import { startAuditWorker, stopAuditWorker } from "@/lib/queue/audit-worker";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { log } from "@/lib/logger";

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  mockAuditRunFindUnique.mockReset().mockResolvedValue({ status: "PENDING" });
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockRunAudit.mockResolvedValue(undefined);
  mockRefineAuditRun.mockResolvedValue({ status: "COMPLETED" });
  mockReconcileCrossRun.mockResolvedValue({ resolvedCount: 0, carriedCount: 0, newCount: 0 });
  cancellation.controller = new AbortController();
  cancellation.watch.mockImplementation(async () => ({
    signal: cancellation.controller.signal,
    stop: cancellation.stop,
  }));
  mockWithAuditRunHeartbeat.mockImplementation(
    async (_auditRunId: string, fn: () => Promise<unknown>) => fn()
  );
  mockAcquireRunLock.mockResolvedValue({
    held: true,
    release: vi.fn().mockResolvedValue(undefined),
  });
  mockAuditRefinementRunUpsert.mockResolvedValue({});
  mockSendRunCompleteEmail.mockResolvedValue({ skipped: false });
  mockSendRunFailedEmail.mockResolvedValue({ skipped: false });
  startAuditWorker();
});

afterEach(async () => {
  await stopAuditWorker();
});

describe("audit worker email hooks", () => {
  it("fires run complete email after completion without blocking job", async () => {
    await workerState.processor!({ data: { auditRunId: "run-1" } });

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({ status: "COMPLETED" }),
      })
    );
    expect(mockSendRunCompleteEmail).toHaveBeenCalledWith("run-1");
  });

  it("marks refinement as failed but still completes the run when refinement throws", async () => {
    mockRefineAuditRun.mockRejectedValue(new Error("refinement exploded"));

    await expect(
      workerState.processor!({ data: { auditRunId: "run-1" } })
    ).resolves.toBeUndefined();

    expect(mockAuditRefinementRunUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { auditRunId: "run-1" },
        update: expect.objectContaining({
          status: "FAILED",
          errorMessage: "Quality review failed. The details are in the server log (run run-1).",
        }),
      })
    );
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({ status: "COMPLETED" }),
      })
    );
    expect(mockSendRunCompleteEmail).toHaveBeenCalledWith("run-1");
    expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
  });

  // The refinement heartbeat lives INSIDE refineAuditRun (co-located with the
  // reviewer-batch progress counter), so the worker does not wrap it. It just runs
  // refineAuditRun for the run.
  it("runs refinement via refineAuditRun when resuming from REFINING (no worker-level heartbeat)", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "REFINING" })
      .mockResolvedValueOnce({ status: "REFINING" });

    await workerState.processor!({ data: { auditRunId: "run-refining" } });

    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-refining", {
      signal: expect.any(AbortSignal),
    });
    expect(mockWithAuditRunHeartbeat).not.toHaveBeenCalled();
  });

  it("runs refinement via refineAuditRun on the normal audit path (no worker-level heartbeat)", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "COMPLETED", errorMessage: null })
      .mockResolvedValueOnce({ previousRunId: null });

    await workerState.processor!({ data: { auditRunId: "run-normal" } });

    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-normal", {
      signal: expect.any(AbortSignal),
    });
    expect(mockWithAuditRunHeartbeat).not.toHaveBeenCalled();
  });

  it("no-ops when another worker already holds the run lock", async () => {
    mockAcquireRunLock.mockResolvedValueOnce({
      held: false,
      release: vi.fn().mockResolvedValue(undefined),
    });

    await workerState.processor!({ data: { auditRunId: "run-1" } });

    expect(mockRunAudit).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports the runner's failure exactly once (watcher saw FAILED: %s)", async (observed) => {
    if (observed) {
      mockRunAudit.mockImplementationOnce(async () => {
        // The status poll observes any terminal row, including the runner's
        // own failure, while the runner is finishing its cleanup.
        cancellation.controller.abort();
      });
    }
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({
        status: "FAILED",
        errorMessage: "code-review-graph CLI not found on PATH",
      });

    await expect(
      workerState.processor!({ data: { auditRunId: "run-1" } })
    ).rejects.toThrow("code-review-graph CLI not found on PATH");

    expect(mockAuditRunUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "COMPLETED" }),
      })
    );
    expect(mockSendRunCompleteEmail).not.toHaveBeenCalled();
    expect(mockSendRunFailedEmail).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  it("fires run failed email and still rejects the job", async () => {
    mockRunAudit.mockRejectedValue(new Error("Audit failed"));

    await expect(
      workerState.processor!({ data: { auditRunId: "run-1" } })
    ).rejects.toThrow("Audit failed");

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({
          status: "FAILED",
          errorMessage: "Audit failed. The details are in the server log (run run-1).",
        }),
      })
    );
    expect(mockSendRunFailedEmail).toHaveBeenCalledWith("run-1");
  });

  // A canceled run is terminal. An error that surfaces after the cancel must not
  // turn into failure effects: the FAILED transition is refused, so no failure
  // email and no rethrow (which would dead-letter the job).
  it("skips the failure effects when the run is already CANCELED", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValue({ status: "CANCELED" });
    mockRunAudit.mockRejectedValue(new Error("Request was aborted."));
    // transitionRun(FAILED) finds the run outside its valid-from set.
    mockAuditRunUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      workerState.processor!({ data: { auditRunId: "run-canceled" } })
    ).resolves.toBeUndefined();

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-canceled" }),
        data: expect.objectContaining({ status: "FAILED" }),
      })
    );
    expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
    expect(mockSendRunCompleteEmail).not.toHaveBeenCalled();
  });

  // A cancel is not a failure: the worker does not try the FAILED edge (the
  // refused edge logs an "illegal edge" warn), and the quiet log keeps the error.
  it("a cancel ends quietly: no FAILED attempt, and the log keeps the error", async () => {
    mockAuditRunFindUnique.mockResolvedValue({ status: "PENDING" });
    mockRunAudit.mockRejectedValue(new AuditCanceledError());

    await expect(
      workerState.processor!({ data: { auditRunId: "run-cancel-quiet" } })
    ).resolves.toBeUndefined();

    const statuses = mockAuditRunUpdateMany.mock.calls.map(
      (c) => (c[0] as { data?: { status?: string } }).data?.status
    );
    expect(statuses).not.toContain("FAILED");
    expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "[AuditWorker] Run no longer active; skipping failure effects",
      expect.objectContaining({ auditRunId: "run-cancel-quiet", error: expect.any(String) })
    );
  });

});

describe("audit worker cancel signal", () => {
  it("watches the run once and hands the signal to the audit, the refinement and the reconcile", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "RUNNING", errorMessage: null })
      .mockResolvedValueOnce({ previousRunId: "run-prev" });

    await workerState.processor!({ data: { auditRunId: "run-1" } });

    const signal = mockRunAudit.mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);
    cancellation.controller.abort();
    expect(signal.aborted).toBe(true);
    expect(cancellation.watch).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(mockRunAudit).toHaveBeenCalledWith("run-1", { continueRun: false, signal });
    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-1", { signal });
    expect(mockReconcileCrossRun).toHaveBeenCalledWith("run-1", { signal });
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("hands the signal to the reconcile on the RECONCILING resume path", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "RECONCILING" })
      .mockResolvedValueOnce({ status: "RECONCILING" });

    await workerState.processor!({ data: { auditRunId: "run-1" } });

    expect(cancellation.watch).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(mockReconcileCrossRun).toHaveBeenCalledWith("run-1", {
      signal: expect.any(AbortSignal),
    });
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("stops the watcher when the job fails", async () => {
    mockRunAudit.mockRejectedValue(new Error("Audit failed"));

    await expect(
      workerState.processor!({ data: { auditRunId: "run-1" } })
    ).rejects.toThrow("Audit failed");

    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("creates no watcher when another worker holds the run lock", async () => {
    mockAcquireRunLock.mockResolvedValueOnce({
      held: false,
      release: vi.fn().mockResolvedValue(undefined),
    });

    await workerState.processor!({ data: { auditRunId: "run-1" } });

    expect(cancellation.watch).not.toHaveBeenCalled();
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
