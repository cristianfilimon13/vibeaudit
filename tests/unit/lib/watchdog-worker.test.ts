import { beforeEach, describe, expect, it, vi } from "vitest";
import { verifyJob } from "@/lib/queue/signing";
import { SourceDisconnectedError } from "@/lib/github/credentials";
import { REDIS_TIMEOUT_MS } from "@/lib/with-timeout";

const logMock = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  apiCall: vi.fn(),
  apiError: vi.fn(),
}));

const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
// transitionRun reads the current status via findUnique when its conditional
// updateMany matches 0 rows (illegal edge / lost race) for the rejection log.
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const redisMock = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  eval: vi.fn(),
}));
const auditQueueMock = vi.hoisted(() => ({
  name: "audit-runs",
  add: vi.fn(),
}));
const cloneQueueMock = vi.hoisted(() => ({
  name: "repo-clone",
  add: vi.fn(),
}));
const graphIndexQueueMock = vi.hoisted(() => ({
  name: "graph-index",
  add: vi.fn(),
}));
const promptGenQueueMock = vi.hoisted(() => ({
  name: "prompt-generation",
  add: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  log: logMock,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    graphIndexRun: { findMany: async () => [] },
    auditRun: {
      findMany: (...args: unknown[]) => mockAuditRunFindMany(...args),
      updateMany: (...args: unknown[]) => mockAuditRunUpdateMany(...args),
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
    },
  },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(() => redisMock),
}));

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: vi.fn(() => auditQueueMock),
}));

vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: vi.fn(() => cloneQueueMock),
}));

vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: vi.fn(() => graphIndexQueueMock),
}));

vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: vi.fn(() => promptGenQueueMock),
}));

vi.mock("@/lib/queue/watchdog-queue", () => ({
  addWatchdogScanJob: vi.fn(),
}));

// The scan asks whether the run is merely queued behind a busy
// worker before it calls the run wedged.
const mockListQueuedRunIds = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/run-jobs", () => ({
  listQueuedRunIds: () => mockListQueuedRunIds(),
}));

vi.mock("bullmq", () => ({
  Worker: class {
    on = vi.fn();
    close = vi.fn();
  },
}));

import {
  processWatchdogScanJob,
  registerWatchdogScanJobWithRetry,
} from "@/lib/queue/watchdog-worker";
import {
  WATCHDOG_MAX_RETRIES,
  WATCHDOG_SCAN_LIMIT,
  WATCHDOG_SNAPSHOT_TTL_SECONDS,
} from "@/lib/watchdog-constants";
import {
  ACTIVE_AUDIT_STATUSES,
  OPAQUE_PROGRESS_STATUSES,
  PROGRESS_TRACKED_STATUSES,
} from "@/lib/audit/run-statuses";
import type { AuditRunStatus } from "@/generated/prisma";

const staleUpdatedAt = new Date("2026-05-22T00:00:00.000Z");

interface ScanRunRow {
  id: string;
  status: AuditRunStatus;
  projectId: string;
  updatedAt: Date;
  lastProgressAt?: Date | null;
  retryCount: number;
  project?: { disconnectedAt: Date | null };
}

// The scan issues TWO findMany queries (progress-tracked phases on
// lastProgressAt, opaque phases on updatedAt). Route each configured run to the
// query whose status set it belongs to, so a single run is never double-counted.
let configuredRuns: ScanRunRow[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  configuredRuns = [];
  mockAuditRunFindMany.mockImplementation((args: unknown) => {
    const statuses = (args as { where: { status: { in: AuditRunStatus[] } } })
      .where.status.in;
    return Promise.resolve(
      configuredRuns.filter((run) => statuses.includes(run.status))
    );
  });
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  redisMock.get.mockResolvedValue(null);
  redisMock.set.mockResolvedValue("OK");
  redisMock.del.mockResolvedValue(1);
  redisMock.eval.mockResolvedValue(1);
  auditQueueMock.add.mockResolvedValue({});
  cloneQueueMock.add.mockResolvedValue({});
  graphIndexQueueMock.add.mockResolvedValue({});
  promptGenQueueMock.add.mockResolvedValue({});
  mockListQueuedRunIds.mockResolvedValue(new Set());
});

describe("processWatchdogScanJob", () => {
  it("partitions the scan into a progress query (lastProgressAt) and an opaque query (updatedAt)", async () => {
    await processWatchdogScanJob();

    // Query A — progress-tracked phases, scanned on lastProgressAt (with an
    // updatedAt fallback for the pre-seed NULL window).
    expect(mockAuditRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: [...PROGRESS_TRACKED_STATUSES] },
          deletedAt: null,
          OR: [
            { lastProgressAt: { lt: expect.any(Date) } },
            { lastProgressAt: null, updatedAt: { lt: expect.any(Date) } },
          ],
        },
        select: {
          id: true,
          status: true,
          projectId: true,
          project: { select: { disconnectedAt: true } },
          updatedAt: true,
          lastProgressAt: true,
          retryCount: true,
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: WATCHDOG_SCAN_LIMIT,
      })
    );

    // Query B — opaque phases (clone/index/pending), scanned on updatedAt.
    expect(mockAuditRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: [...OPAQUE_PROGRESS_STATUSES] },
          deletedAt: null,
          updatedAt: { lt: expect.any(Date) },
        },
        take: WATCHDOG_SCAN_LIMIT,
      })
    );
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  it("keeps the progress OR, deduplicates moved rows, and shares a single queue lookup across pages and phases", async () => {
    const rows: ScanRunRow[] = Array.from({ length: 100 }, (_, i) => ({
      id: `run-${String(i).padStart(3, "0")}`, status: "RUNNING", projectId: `p-${i}`,
      updatedAt: staleUpdatedAt, lastProgressAt: staleUpdatedAt, retryCount: 0,
    }));
    const last = { ...rows[0], id: "run-100" };
    const opaque = { ...rows[0], id: "run-101", status: "PENDING" };
    const moved = { ...rows[0], updatedAt: new Date() };
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());
    mockListQueuedRunIds.mockResolvedValueOnce(new Set(rows.map((run) => run.id)));
    mockAuditRunFindMany.mockResolvedValueOnce(rows).mockResolvedValueOnce([last, moved])
      .mockResolvedValueOnce([opaque]);
    await processWatchdogScanJob();

    const first = mockAuditRunFindMany.mock.calls[0][0].where;
    expect(first.AND).toBeUndefined();
    expect(mockAuditRunFindMany.mock.calls[1][0].where).toEqual({
      ...first,
      AND: [{ OR: [
        { updatedAt: { gt: staleUpdatedAt } },
        { updatedAt: staleUpdatedAt, id: { gt: "run-099" } },
      ] }],
    });
    expect(redisMock.get).toHaveBeenCalledTimes(102);
    expect(mockListQueuedRunIds).toHaveBeenCalledOnce();
    expect(auditQueueMock.add.mock.calls.map(([, data]) => data.auditRunId)).toEqual(["run-100", "run-101"]);
    expect(logMock.info).toHaveBeenCalledWith("[WatchdogWorker] Heartbeat", {
      scannedRuns: 102, staleConfirmed: 102, requeued: 2, failed: 0,
    });

    configuredRuns = [rows[0]];
    await processWatchdogScanJob();
    expect(mockListQueuedRunIds).toHaveBeenCalledTimes(2);
    expect(auditQueueMock.add.mock.calls.at(-1)?.[1].auditRunId).toBe("run-000");
  });

  it("pages a full opaque batch to exhaustion even when every row is waiting", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: `run-${i}`, status: "PENDING", updatedAt: staleUpdatedAt, retryCount: 0,
    }));
    mockAuditRunFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    await processWatchdogScanJob();
    expect(mockAuditRunFindMany).toHaveBeenCalledTimes(3);
    expect(redisMock.set).toHaveBeenCalledTimes(100);
    expect(mockListQueuedRunIds).not.toHaveBeenCalled();
  });

  it("never reports a failed page query as a completed scan", async () => {
    mockAuditRunFindMany.mockRejectedValueOnce(new Error("page unavailable"));
    await expect(processWatchdogScanJob()).rejects.toThrow("page unavailable");
    expect(logMock.info).not.toHaveBeenCalled();
  });

  it("the two status sets partition ACTIVE_AUDIT_STATUSES (no gap, no overlap)", () => {
    const union = [...PROGRESS_TRACKED_STATUSES, ...OPAQUE_PROGRESS_STATUSES];
    expect(new Set(union).size).toBe(union.length); // no overlap
    expect(new Set(union)).toEqual(new Set(ACTIVE_AUDIT_STATUSES)); // no gap
  });

  it("stores a first snapshot and waits for the next scan", async () => {
    configuredRuns = [
      { id: "run-1", status: "RUNNING", projectId: "proj-1", updatedAt: staleUpdatedAt, lastProgressAt: staleUpdatedAt, retryCount: 0 },
    ];

    await processWatchdogScanJob();

    expect(redisMock.set).toHaveBeenCalledWith(
      "watchdog:snapshot:run-1",
      staleUpdatedAt.toISOString(),
      "EX",
      WATCHDOG_SNAPSHOT_TTL_SECONDS,
      "NX"
    );
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
    expect(mockListQueuedRunIds).not.toHaveBeenCalled();
    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("detects a wedged run whose updatedAt is FRESH but lastProgressAt is FROZEN", async () => {
    // The heartbeat keeps updatedAt moving every 5 min, so an updatedAt-only
    // scan never flags a hung domain. lastProgressAt is the
    // honest signal — frozen here because no domain completed.
    const freshUpdatedAt = new Date(Date.now() - 60 * 1000); // 1 min ago — looks alive
    configuredRuns = [
      { id: "run-wedged", status: "RUNNING", projectId: "proj-1", updatedAt: freshUpdatedAt, lastProgressAt: staleUpdatedAt, retryCount: 1 },
    ];
    // 2nd scan: snapshot of the watched column (lastProgressAt) matches → confirmed stale.
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    // Snapshot must be keyed off lastProgressAt, NOT the fresh updatedAt.
    expect(auditQueueMock.add).toHaveBeenCalledWith(
      "watchdog-retry-run-wedged",
      expect.objectContaining({ auditRunId: "run-wedged", continueRun: true }),
      { jobId: "run-wedged-watchdog-retry-2" }
    );
  });

  it("does NOT act on a run advancing lastProgressAt even though it surfaced", async () => {
    // lastProgressAt only 5 min old → below the 60-min active window → never stale.
    const recentProgress = new Date(Date.now() - 5 * 60 * 1000);
    configuredRuns = [
      { id: "run-live", status: "RUNNING", projectId: "proj-1", updatedAt: staleUpdatedAt, lastProgressAt: recentProgress, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(redisMock.get).not.toHaveBeenCalled();
    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("clears a snapshot when the run has progressed", async () => {
    configuredRuns = [
      { id: "run-1", status: "RUNNING", projectId: "proj-1", updatedAt: staleUpdatedAt, lastProgressAt: staleUpdatedAt, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue("2026-05-21T23:30:00.000Z");

    await processWatchdogScanJob();

    expect(redisMock.eval).toHaveBeenCalledWith(expect.any(String), 1, "watchdog:snapshot:run-1", "2026-05-21T23:30:00.000Z");
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("increments retryCount and re-queues confirmed stuck runs with continueRun", async () => {
    configuredRuns = [
      { id: "run-1", status: "RUNNING", projectId: "proj-1", updatedAt: staleUpdatedAt, lastProgressAt: staleUpdatedAt, retryCount: 1 },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith({
      where: { id: "run-1", retryCount: 1, status: "RUNNING", deletedAt: null },
      data: { retryCount: 2 },
    });
    expect(auditQueueMock.add).toHaveBeenCalledWith(
      "watchdog-retry-run-1",
      expect.objectContaining({
        auditRunId: "run-1",
        continueRun: true,
        __sig: expect.any(String),
      }),
      { jobId: "run-1-watchdog-retry-2" }
    );
    expect(redisMock.eval).toHaveBeenCalledWith(expect.any(String), 1, "watchdog:snapshot:run-1", staleUpdatedAt.toISOString());
  });

  it("re-queues a stale RECONCILING run via the audit queue (resumes idempotently)", async () => {
    configuredRuns = [
      { id: "run-r", status: "RECONCILING", projectId: "proj-r", updatedAt: staleUpdatedAt, lastProgressAt: staleUpdatedAt, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(auditQueueMock.add).toHaveBeenCalledWith(
      "watchdog-retry-run-r",
      expect.objectContaining({
        auditRunId: "run-r",
        continueRun: true,
        __sig: expect.any(String),
      }),
      { jobId: "run-r-watchdog-retry-1" }
    );
  });

  it("marks confirmed stuck runs FAILED after max retries (conditional, guards against cancel race)", async () => {
    configuredRuns = [
      {
        id: "run-1",
        status: "RUNNING",
        projectId: "proj-1",
        updatedAt: staleUpdatedAt,
        lastProgressAt: staleUpdatedAt,
        retryCount: WATCHDOG_MAX_RETRIES,
      },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "AUDIT",
          errorMessage: "Watchdog: max retries exceeded",
        }),
      })
    );
    expect(auditQueueMock.add).not.toHaveBeenCalled();
    expect(redisMock.eval).toHaveBeenCalledWith(expect.any(String), 1, "watchdog:snapshot:run-1", staleUpdatedAt.toISOString());
  });

  it("cancel-race — max-retries FAILED write skipped when run already terminal (count=0)", async () => {
    configuredRuns = [
      {
        id: "run-1",
        status: "RUNNING",
        projectId: "proj-1",
        updatedAt: staleUpdatedAt,
        lastProgressAt: staleUpdatedAt,
        retryCount: WATCHDOG_MAX_RETRIES,
      },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());
    // Simulate cancel having already won the race: the conditional updateMany
    // finds the row terminal (CANCELED) and applies nothing.
    mockAuditRunUpdateMany.mockResolvedValueOnce({ count: 0 });

    await processWatchdogScanJob();

    // Watchdog still cleans up its snapshot key; it must NOT raise an error
    // and must NOT requeue the run.
    expect(redisMock.eval).toHaveBeenCalledWith(expect.any(String), 1, "watchdog:snapshot:run-1", staleUpdatedAt.toISOString());
    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("re-queues stale PREPARING_INDEX run via graph-index queue (opaque phase, updatedAt)", async () => {
    configuredRuns = [
      {
        id: "run-9",
        status: "PREPARING_INDEX",
        projectId: "proj-9",
        updatedAt: staleUpdatedAt,
        lastProgressAt: null,
        retryCount: 0,
      },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(graphIndexQueueMock.add).toHaveBeenCalledWith(
      "watchdog-index-run-9-1",
      expect.objectContaining({
        projectId: "proj-9",
        auditRunId: "run-9",
        triggeredBy: "manual-retry",
        __sig: expect.any(String),
      }),
      { jobId: "run-9-watchdog-retry-1" }
    );
    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("re-queues stale PREPARING_CLONE run via repo-clone queue (opaque phase, updatedAt)", async () => {
    configuredRuns = [
      {
        id: "run-c",
        status: "PREPARING_CLONE",
        projectId: "proj-c",
        updatedAt: staleUpdatedAt,
        lastProgressAt: null,
        retryCount: 0,
      },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(cloneQueueMock.add).toHaveBeenCalledWith(
      "watchdog-clone-run-c-1",
      expect.objectContaining({
        projectId: "proj-c",
        auditRunId: "run-c",
        __sig: expect.any(String),
      }),
      { jobId: "run-c-watchdog-retry-1" }
    );
  });

  it("marks stale PREPARING_PROMPTS run FAILED with failedPhase=PROMPTS after max retries", async () => {
    configuredRuns = [
      {
        id: "run-p",
        status: "PREPARING_PROMPTS",
        projectId: "proj-p",
        updatedAt: staleUpdatedAt,
        lastProgressAt: staleUpdatedAt,
        retryCount: WATCHDOG_MAX_RETRIES,
      },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-p" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "PROMPTS",
        }),
      })
    );
  });

  // The checklist compile fails on its own phase.
  it("marks stale PREPARING_CHECKLIST run FAILED with failedPhase=CHECKLIST_COMPILE after max retries", async () => {
    configuredRuns = [
      {
        id: "run-cl",
        status: "PREPARING_CHECKLIST",
        projectId: "proj-cl",
        updatedAt: staleUpdatedAt,
        lastProgressAt: staleUpdatedAt,
        retryCount: WATCHDOG_MAX_RETRIES,
      },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-cl" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "CHECKLIST_COMPILE",
        }),
      })
    );
  });

  it("does NOT act on an active (RUNNING) run stale by only 15min — active window stays 60min", async () => {
    const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000);
    configuredRuns = [
      { id: "run-1", status: "RUNNING", projectId: "proj-1", updatedAt: fifteenMinAgo, lastProgressAt: fifteenMinAgo, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue(fifteenMinAgo.toISOString());

    await processWatchdogScanJob();

    expect(redisMock.get).not.toHaveBeenCalled();
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("does NOT act on a PREPARING_PROMPTS run stale by only 5min — below the 10min preparing window", async () => {
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    configuredRuns = [
      { id: "run-p", status: "PREPARING_PROMPTS", projectId: "proj-p", updatedAt: fiveMinAgo, lastProgressAt: fiveMinAgo, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue(fiveMinAgo.toISOString());

    await processWatchdogScanJob();

    expect(redisMock.get).not.toHaveBeenCalled();
    expect(promptGenQueueMock.add).not.toHaveBeenCalled();
  });

  it("re-queues a PREPARING_PROMPTS run stale by 15min — preparing window is 10min", async () => {
    const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000);
    configuredRuns = [
      { id: "run-p", status: "PREPARING_PROMPTS", projectId: "proj-p", updatedAt: fifteenMinAgo, lastProgressAt: fifteenMinAgo, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue(fifteenMinAgo.toISOString());

    await processWatchdogScanJob();

    expect(promptGenQueueMock.add).toHaveBeenCalledWith(
      "watchdog-prompts-run-p-1",
      expect.objectContaining({
        projectId: "proj-p",
        auditRunId: "run-p",
        __sig: expect.any(String),
      }),
      { jobId: "run-p-watchdog-retry-1" }
    );
  });

  it("Heartbeat scannedRuns counts only per-phase-stale runs, not the broad query window", async () => {
    const notYetStalePreparing = new Date(Date.now() - 5 * 60 * 1000); // < 10min preparing window
    configuredRuns = [
      // Confirmed stale → requeued (triggers the Heartbeat log via tookAction).
      { id: "run-stale", status: "RUNNING", projectId: "proj-1", updatedAt: staleUpdatedAt, lastProgressAt: staleUpdatedAt, retryCount: 0 },
      // Surfaced by the broad query window but NOT yet stale for its phase → skipped.
      { id: "run-fresh", status: "PREPARING_PROMPTS", projectId: "proj-2", updatedAt: notYetStalePreparing, lastProgressAt: notYetStalePreparing, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(logMock.info).toHaveBeenCalledWith(
      "[WatchdogWorker] Heartbeat",
      expect.objectContaining({
        scannedRuns: 1,
        staleConfirmed: 1,
        requeued: 1,
        failed: 0,
      })
    );
  });

  it("marks stale REFINING run FAILED with failedPhase=REFINE after max retries", async () => {
    configuredRuns = [
      {
        id: "run-r",
        status: "REFINING",
        projectId: "proj-r",
        updatedAt: staleUpdatedAt,
        lastProgressAt: staleUpdatedAt,
        retryCount: WATCHDOG_MAX_RETRIES,
      },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-r" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "REFINE",
        }),
      })
    );
  });

  it("a stuck PENDING run with NULL lastProgressAt is still caught via updatedAt", async () => {
    // PENDING has no heartbeat (Query B) → updatedAt is the honest signal even though
    // lastProgressAt was never seeded.
    configuredRuns = [
      { id: "run-pend", status: "PENDING", projectId: "proj-1", updatedAt: staleUpdatedAt, lastProgressAt: null, retryCount: 0 },
    ];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());

    await processWatchdogScanJob();

    expect(auditQueueMock.add).toHaveBeenCalledWith(
      "watchdog-retry-run-pend",
      expect.objectContaining({ auditRunId: "run-pend", continueRun: true }),
      { jobId: "run-pend-watchdog-retry-1" }
    );
  });
});

describe("watchdog recovery races", () => {
  const run = (id: string, status: AuditRunStatus = "RUNNING"): ScanRunRow => ({
    id, status, projectId: "project-" + id, retryCount: 1,
    updatedAt: staleUpdatedAt, lastProgressAt: staleUpdatedAt,
  });

  beforeEach(() => {
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());
  });

  it.each([
    ["PREPARING_CLONE", cloneQueueMock],
    ["PREPARING_INDEX", graphIndexQueueMock],
    ["PREPARING_PROMPTS", promptGenQueueMock],
    ["RUNNING", auditQueueMock],
  ] as const)("signs %s before spending a retry and clears only the expected snapshot last", async (status, queue) => {
    configuredRuns = [run("target", status)];
    await processWatchdogScanJob();
    expect(queue.add).toHaveBeenCalledOnce();
    const [name, data, options] = queue.add.mock.calls[0];
    expect(verifyJob({ name, data, queueName: queue.name })).toBe(true);
    expect(options).toEqual({ jobId: "target-watchdog-retry-2" });
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "target", status, retryCount: 1, deletedAt: null }),
      data: { retryCount: 2 },
    });
    expect(redisMock.eval).toHaveBeenCalledWith(expect.any(String), 1, "watchdog:snapshot:target", staleUpdatedAt.toISOString());
    expect(queue.add.mock.invocationCallOrder[0]).toBeLessThan(mockAuditRunUpdateMany.mock.invocationCallOrder[0]);
    expect(mockAuditRunUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(redisMock.eval.mock.invocationCallOrder[0]);
  });

  it("isolates Redis and enqueue failures and retries the original job id", async () => {
    configuredRuns = [run("redis"), run("failed"), run("ok")];
    redisMock.get.mockRejectedValueOnce(new Error("snapshot unavailable"));
    auditQueueMock.add.mockRejectedValueOnce(new Error("queue unavailable"));
    await processWatchdogScanJob();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledOnce();
    expect(mockAuditRunUpdateMany.mock.calls[0][0].where.id).toBe("ok");
    expect(redisMock.eval).toHaveBeenCalledOnce();
    expect(redisMock.eval.mock.calls[0][2]).toBe("watchdog:snapshot:ok");
    expect(logMock.error).toHaveBeenCalledTimes(2);
    configuredRuns = [run("failed")];
    await processWatchdogScanJob();
    expect(auditQueueMock.add.mock.calls.map(([, , opts]) => opts.jobId)).toEqual([
      "failed-watchdog-retry-2", "ok-watchdog-retry-2", "failed-watchdog-retry-2",
    ]);
  });

  it.each(["snapshot", "enqueue"])("moves past a hung %s without spending that retry", async (step) => {
    vi.useFakeTimers();
    try {
      configuredRuns = [run("stalled"), run("other")];
      (step === "snapshot" ? redisMock.get : auditQueueMock.add)
        .mockReturnValueOnce(new Promise(() => {}));
      const scan = processWatchdogScanJob();
      await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);
      expect(mockAuditRunUpdateMany).toHaveBeenCalledOnce();
      expect(mockAuditRunUpdateMany.mock.calls[0][0].where.id).toBe("other");
      expect(redisMock.eval).toHaveBeenCalledOnce();
      expect(redisMock.eval.mock.calls[0][2]).toBe("watchdog:snapshot:other");
      await scan;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a Redis outage for the scan while still closing disconnected runs", async () => {
    vi.useFakeTimers();
    try {
      configuredRuns = [
        ...Array.from({ length: 12 }, (_, i) => run(String(i))),
        { ...run("offline"), project: { disconnectedAt: staleUpdatedAt } },
      ];
      redisMock.get.mockImplementation(() => new Promise(() => {}));
      const finished = vi.fn();
      const scan = processWatchdogScanJob().then(finished);
      await vi.advanceTimersByTimeAsync(2 * REDIS_TIMEOUT_MS);
      expect(finished).toHaveBeenCalledOnce();
      await scan;
      expect(redisMock.get).toHaveBeenCalledTimes(2);
      expect(mockAuditRunUpdateMany).toHaveBeenCalledOnce();
      expect(mockAuditRunUpdateMany.mock.calls[0][0].where.id).toBe("offline");
      expect(auditQueueMock.add).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never retries a stalled queue listing for each candidate", async () => {
    vi.useFakeTimers();
    try {
      configuredRuns = [run("first"), run("second"), run("third")];
      mockListQueuedRunIds.mockReturnValueOnce(new Promise(() => {}));
      const finished = vi.fn();
      const scan = processWatchdogScanJob().then(finished);
      await vi.advanceTimersByTimeAsync(5 * REDIS_TIMEOUT_MS);
      expect(finished).toHaveBeenCalledOnce();
      await scan;
      expect(mockListQueuedRunIds).toHaveBeenCalledOnce();
      expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
      expect(auditQueueMock.add).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects the queued retry after interruption between enqueue and the conditional write", async () => {
    configuredRuns = [run("interrupted")];
    mockAuditRunUpdateMany.mockRejectedValueOnce(new Error("DB interrupted"));
    await processWatchdogScanJob();
    mockListQueuedRunIds.mockResolvedValueOnce(new Set(["interrupted"]));
    await processWatchdogScanJob();
    expect(auditQueueMock.add).toHaveBeenCalledOnce();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledOnce();
    expect(redisMock.eval).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it("losing a retry race never clears another scan's snapshot or counts a recovery", async () => {
    configuredRuns = [run("lost"), run("won")];
    mockAuditRunUpdateMany.mockResolvedValueOnce({ count: 0 });
    await processWatchdogScanJob();
    expect(redisMock.eval).toHaveBeenCalledOnce();
    expect(redisMock.eval.mock.calls[0][2]).toBe("watchdog:snapshot:won");
    expect(logMock.info).toHaveBeenCalledWith("[WatchdogWorker] Heartbeat", {
      scannedRuns: 2, staleConfirmed: 2, requeued: 1, failed: 0,
    });
  });

  it("fails a disconnected source immediately without probing the queue or waiting on Redis", async () => {
    configuredRuns = [{ ...run("offline", "PREPARING_INDEX"), project: { disconnectedAt: new Date() } }];
    await processWatchdogScanJob();
    expect(redisMock.get).not.toHaveBeenCalled();
    expect(mockListQueuedRunIds).not.toHaveBeenCalled();
    expect(graphIndexQueueMock.add).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "FAILED", failedPhase: "INDEX", completedAt: expect.any(Date),
        errorMessage: "This project's source is disconnected. Reconnect it, then start a new run." },
    }));
    expect(redisMock.del).toHaveBeenCalledWith("watchdog:snapshot:offline");
  });

  it("a disconnect at enqueue fails the right phase and respects a concurrent cancel", async () => {
    configuredRuns = [run("cancel", "RECONCILING"), run("fail", "REFINING")];
    auditQueueMock.add.mockRejectedValue(new SourceDisconnectedError("project", "source_disconnected"));
    mockAuditRunUpdateMany.mockResolvedValueOnce({ count: 0 });
    await processWatchdogScanJob();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledTimes(2);
    const writes = mockAuditRunUpdateMany.mock.calls.map(([arg]) => arg.data);
    expect(writes.map((data) => data.failedPhase)).toEqual(["RECONCILE", "REFINE"]);
    expect(writes.every((data) => data.status === "FAILED" && data.retryCount === undefined)).toBe(true);
    expect(logMock.info).toHaveBeenCalledWith("[WatchdogWorker] Heartbeat", {
      scannedRuns: 2, staleConfirmed: 2, requeued: 0, failed: 1,
    });
  });

  it("a queued job takes precedence over the retry limit", async () => {
    configuredRuns = [{ ...run("waiting"), retryCount: WATCHDOG_MAX_RETRIES }];
    mockListQueuedRunIds.mockResolvedValueOnce(new Set(["waiting"]));
    await processWatchdogScanJob();
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("does not fail exhausted runs or spend retries when the shared queue snapshot changes", async () => {
    configuredRuns = [
      { ...run("exhausted"), retryCount: WATCHDOG_MAX_RETRIES },
      run("retry-available"),
    ];
    mockListQueuedRunIds.mockRejectedValueOnce(new Error("Queue changed during pending-job probe"));

    await processWatchdogScanJob();

    expect(mockListQueuedRunIds).toHaveBeenCalledOnce();
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
    expect(auditQueueMock.add).not.toHaveBeenCalled();
    expect(redisMock.eval).not.toHaveBeenCalled();
  });
});

describe("registerWatchdogScanJobWithRetry", () => {
  it("retries registration and logs success", async () => {
    const addScanJob = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("redis unavailable"))
      .mockResolvedValueOnce(undefined);

    await registerWatchdogScanJobWithRetry({
      maxAttempts: 3,
      retryBaseDelayMs: 0,
      addScanJob,
    });

    expect(addScanJob).toHaveBeenCalledTimes(2);
    expect(logMock.error).toHaveBeenCalledWith(
      "[WatchdogWorker] Failed to register repeating job",
      expect.objectContaining({ attempt: 1, maxAttempts: 3 })
    );
    expect(logMock.info).toHaveBeenCalledWith(
      "[WatchdogWorker] Repeating scan job registered",
      { attempt: 2 }
    );
  });

  it("throws after the final registration attempt", async () => {
    const addScanJob = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(new Error("redis unavailable"));

    await expect(
      registerWatchdogScanJobWithRetry({
        maxAttempts: 2,
        retryBaseDelayMs: 0,
        addScanJob,
      })
    ).rejects.toThrow("redis unavailable");

    expect(addScanJob).toHaveBeenCalledTimes(2);
    expect(logMock.error).toHaveBeenCalledWith(
      "[WatchdogWorker] Failed to register repeating job",
      expect.objectContaining({ attempt: 2, maxAttempts: 2 })
    );
  });
});

/**
 * A queued run is not a wedged run.
 *
 * The audit worker runs at `concurrency: 1`. On 2026-08-20 the replacement for
 * a production run sat PENDING for 2h10m behind a job that was ignoring its own
 * cancel; the watchdog read that wait as a wedge, re-queued it, and burned a
 * retry. Three of those would have marked a perfectly healthy run FAILED.
 */
describe("processWatchdogScanJob — queued vs wedged", () => {
  const queuedRun = (): ScanRunRow => ({
    id: "run-queued",
    status: "PENDING",
    projectId: "project-1",
    updatedAt: staleUpdatedAt,
    lastProgressAt: staleUpdatedAt,
    retryCount: 0,
  });

  it("does not re-queue a run whose job is still waiting for a free worker", async () => {
    configuredRuns = [queuedRun()];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());
    mockListQueuedRunIds.mockResolvedValue(new Set(["run-queued"]));

    await processWatchdogScanJob();

    expect(auditQueueMock.add).not.toHaveBeenCalled();
  });

  it("does not burn a retry on a run that is only queued", async () => {
    configuredRuns = [queuedRun()];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());
    mockListQueuedRunIds.mockResolvedValue(new Set(["run-queued"]));

    await processWatchdogScanJob();

    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
  });

  it("still recovers a run whose job really did disappear", async () => {
    configuredRuns = [queuedRun()];
    redisMock.get.mockResolvedValue(staleUpdatedAt.toISOString());
    mockListQueuedRunIds.mockResolvedValue(new Set());

    await processWatchdogScanJob();

    expect(auditQueueMock.add).toHaveBeenCalled();
  });
});
