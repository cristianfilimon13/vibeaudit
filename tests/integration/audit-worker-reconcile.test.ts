import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

const mockRunAudit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/runner", () => ({ runAudit: (...a: unknown[]) => mockRunAudit(...a) }));

const mockRefineAuditRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...a: unknown[]) => mockRefineAuditRun(...a),
}));

const mockReconcileCrossRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/lineage/reconcile", () => ({
  reconcileCrossRun: (...a: unknown[]) => mockReconcileCrossRun(...a),
}));

// The job's cancel watcher owns a DB poller; the tests hand out a live signal.
const cancellation = vi.hoisted(() => ({ signal: new AbortController().signal }));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: vi.fn(async () => ({ signal: cancellation.signal, stop: vi.fn() })),
}));

const mockWithAuditRunHeartbeat = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/run-heartbeat", () => ({
  withAuditRunHeartbeat: (...a: unknown[]) => mockWithAuditRunHeartbeat(...a),
}));

const mockAcquireRunLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/run-lock", () => ({
  acquireRunLock: (...a: unknown[]) => mockAcquireRunLock(...a),
}));

const mockSendRunCompleteEmail = vi.hoisted(() => vi.fn());
const mockSendRunFailedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: (...a: unknown[]) => mockSendRunCompleteEmail(...a),
  sendRunFailedEmail: (...a: unknown[]) => mockSendRunFailedEmail(...a),
}));

type Processor = (job: { data: { auditRunId: string; continueRun?: boolean } }) => Promise<void>;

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
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
    },
    auditRefinementRun: {
      upsert: (...a: unknown[]) => mockAuditRefinementRunUpsert(...a),
    },
  },
}));

import { startAuditWorker, stopAuditWorker } from "@/lib/queue/audit-worker";

const completedUpdateMany = (call: unknown[]) =>
  (call[0] as { data?: { status?: string } })?.data?.status === "COMPLETED";
const reconcilingUpdateMany = (call: unknown[]) =>
  (call[0] as { data?: { status?: string } })?.data?.status === "RECONCILING";

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockRunAudit.mockResolvedValue(undefined);
  mockAcquireRunLock.mockResolvedValue({ held: true, release: vi.fn().mockResolvedValue(undefined) });
  mockWithAuditRunHeartbeat.mockImplementation((_id: string, fn: () => unknown) => fn());
  mockRefineAuditRun.mockResolvedValue({ status: "COMPLETED" });
  mockReconcileCrossRun.mockResolvedValue({ resolvedCount: 1, carriedCount: 2, newCount: 3 });
  mockAuditRefinementRunUpsert.mockResolvedValue({});
  mockSendRunCompleteEmail.mockResolvedValue({ skipped: false });
  mockSendRunFailedEmail.mockResolvedValue({ skipped: false });
  startAuditWorker();
});

afterEach(async () => {
  await stopAuditWorker();
});

describe("audit worker — RECONCILING phase", () => {
  it("transitions a comparative run through RECONCILING → COMPLETED", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "RUNNING", errorMessage: null })
      .mockResolvedValueOnce({ previousRunId: "run-prev" });

    await workerState.processor!({ data: { auditRunId: "run-1" } });

    expect(mockReconcileCrossRun).toHaveBeenCalledWith("run-1", { signal: expect.any(AbortSignal) });
    expect(mockAuditRunUpdateMany.mock.calls.some(reconcilingUpdateMany)).toBe(true);
    expect(mockAuditRunUpdateMany.mock.calls.some(completedUpdateMany)).toBe(true);
    expect(mockSendRunCompleteEmail).toHaveBeenCalledWith("run-1");
  });

  it("skips RECONCILING for a run without previousRunId", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "RUNNING", errorMessage: null })
      .mockResolvedValueOnce({ previousRunId: null });

    await workerState.processor!({ data: { auditRunId: "run-1" } });

    expect(mockReconcileCrossRun).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany.mock.calls.some(reconcilingUpdateMany)).toBe(false);
    expect(mockAuditRunUpdateMany.mock.calls.some(completedUpdateMany)).toBe(true);
  });

  it("resumes a redelivered RECONCILING job into reconcile only (no re-audit)", async () => {
    mockAuditRunFindUnique.mockResolvedValue({ status: "RECONCILING" });

    await workerState.processor!({ data: { auditRunId: "run-1" } });

    expect(mockRunAudit).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).not.toHaveBeenCalled();
    expect(mockReconcileCrossRun).toHaveBeenCalledWith("run-1", { signal: expect.any(AbortSignal) });
    expect(mockAuditRunUpdateMany.mock.calls.some(completedUpdateMany)).toBe(true);
  });

  it("surfaces a reconcile failure as FAILED with failedPhase RECONCILE", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "RUNNING", errorMessage: null })
      .mockResolvedValueOnce({ previousRunId: "run-prev" })
      .mockResolvedValueOnce({ status: "RECONCILING" });
    mockReconcileCrossRun.mockRejectedValue(new Error("reconcile boom"));

    await expect(
      workerState.processor!({ data: { auditRunId: "run-1" } })
    ).rejects.toThrow("reconcile boom");

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED", failedPhase: "RECONCILE" }),
      })
    );
    expect(mockSendRunFailedEmail).toHaveBeenCalledWith("run-1");
    expect(mockSendRunCompleteEmail).not.toHaveBeenCalled();
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
