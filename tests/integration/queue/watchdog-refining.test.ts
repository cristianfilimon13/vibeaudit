import { beforeEach, describe, expect, it, vi } from "vitest";

const redisState = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  eval: vi.fn(),
}));
const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockQueueAdd = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => redisState,
}));

// The scan asks whether the run is merely queued before calling it
// wedged. This suite is about the REFINING heartbeat, so answer "not queued".
vi.mock("@/lib/queue/run-jobs", () => ({
  listQueuedRunIds: vi.fn().mockResolvedValue(new Set()),
}));

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: (...args: unknown[]) => mockQueueAdd(...args) }),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    graphIndexRun: { findMany: async () => [] },
    auditRun: {
      findMany: (...args: unknown[]) => mockAuditRunFindMany(...args),
      updateMany: (...args: unknown[]) => mockAuditRunUpdateMany(...args),
    },
  },
}));

import { processWatchdogScanJob } from "@/lib/queue/watchdog-worker";

describe("processWatchdogScanJob for refining runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisState.set.mockResolvedValue("OK");
    redisState.eval.mockResolvedValue(1);
    mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
    mockQueueAdd.mockResolvedValue({});
  });

  it("re-queues stale REFINING runs whose heartbeat has not advanced", async () => {
    const updatedAt = new Date("2026-05-23T00:00:00.000Z");
    mockAuditRunFindMany.mockResolvedValueOnce([
      { id: "run-1", status: "REFINING", updatedAt: new Date(), lastProgressAt: updatedAt,
        project: { disconnectedAt: null }, retryCount: 0 },
    ]).mockResolvedValueOnce([]);
    redisState.get.mockResolvedValue(updatedAt.toISOString());

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith({
      where: { id: "run-1", deletedAt: null, status: "REFINING", retryCount: 0 },
      data: { retryCount: 1 },
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "watchdog-retry-run-1",
      expect.objectContaining({
        auditRunId: "run-1",
        continueRun: true,
        __sig: expect.any(String),
      }),
      { jobId: "run-1-watchdog-retry-1" }
    );
  });

  it("leaves healthy REFINING runs alone when the snapshot changed", async () => {
    const updatedAt = new Date("2026-05-23T00:00:00.000Z");
    mockAuditRunFindMany.mockResolvedValueOnce([
      { id: "run-1", status: "REFINING", updatedAt: new Date(), lastProgressAt: updatedAt,
        project: { disconnectedAt: null }, retryCount: 0 },
    ]).mockResolvedValueOnce([]);
    redisState.get.mockResolvedValue("2026-05-22T00:00:00.000Z");

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(redisState.eval).toHaveBeenCalled();
  });
});
