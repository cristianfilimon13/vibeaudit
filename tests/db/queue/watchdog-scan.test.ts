import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditRunStatus, Prisma } from "@/generated/prisma";
import { withTx, type TxClient } from "../helpers/tx-fixture";
import { processWatchdogScanJob } from "@/lib/queue/watchdog-worker";

// Only rows owned by this fixture may enter the scan. Queries, ordering,
// updates, constraints and the retry count guard run against PostgreSQL.
const state = vi.hoisted(() => ({
  tx: null as TxClient | null,
  prefix: "",
  afterRead: vi.fn(),
  add: vi.fn(),
  getJobs: vi.fn(),
  getRanges: vi.fn(),
  redis: { get: vi.fn(), set: vi.fn(), del: vi.fn(), eval: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    graphIndexRun: { findMany: async () => [] },
    auditRun: {
      findMany: async (args: Prisma.AuditRunFindManyArgs) => {
        const rows = await state.tx!.auditRun.findMany({
          ...args,
          where: { ...args.where, id: { startsWith: state.prefix } },
        });
        await state.afterRead();
        return rows;
      },
      findUnique: (args: Prisma.AuditRunFindUniqueArgs) => state.tx!.auditRun.findUnique(args),
      updateMany: (args: Prisma.AuditRunUpdateManyArgs) => state.tx!.auditRun.updateMany(args),
    },
  },
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => state.redis }));
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ name: "audit-runs", add: state.add, getJobs: state.getJobs, getRanges: state.getRanges }),
}));
vi.mock("@/lib/queue/repo-clone-queue", () => ({ getRepoCloneQueue: () => ({ getJobs: async () => [] }) }));
vi.mock("@/lib/queue/graph-index-queue", () => ({ getGraphIndexQueue: () => ({ getJobs: async () => [] }) }));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({ getPromptGenerationQueue: () => ({ getJobs: async () => [] }) }));
vi.mock("@/lib/env", () => ({ validateEnv: () => ({ QUEUE_SIGNING_ENFORCE: false }) }));
vi.mock("@/lib/logger", () => ({
  log: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const stale = new Date("2026-01-01T00:00:00Z");
async function seed(tx: TxClient, count: number, status: AuditRunStatus) {
  state.tx = tx;
  state.prefix = crypto.randomUUID();
  const user = await tx.user.create({ data: { email: `${state.prefix}@example.com` } });
  const ids = Array.from({ length: count }, (_, i) => `${state.prefix}-${String(i).padStart(3, "0")}`);
  await tx.project.createMany({
    data: ids.map((id) => ({ id, name: id, slug: id, userId: user.id, repoPath: "/tmp/watchdog" })),
  });
  await tx.auditRun.createMany({
    data: ids.map((id) => ({
      id, projectId: id, slug: id, status, updatedAt: stale, lastProgressAt: stale,
    })),
  });
  return ids;
}

describe("watchdog scan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.redis.get.mockResolvedValue(stale.toISOString());
    state.getJobs.mockResolvedValue([]);
    state.add.mockResolvedValue({});
  });

  it.each(["RUNNING", "PENDING"] as const)("recovers the 101st %s at the same timestamp as 100 waiting runs", async (status) => {
    await withTx(async (tx) => {
      const ids = await seed(tx, 101, status);
      const waiting = ids.slice(0, 100).map((auditRunId) => ({ id: auditRunId, data: { auditRunId } }));
      state.getRanges.mockResolvedValue(ids.slice(0, 100));
      state.getJobs.mockImplementation(async (_states, start = 0, end = -1) =>
        waiting.slice(start, end === -1 ? undefined : end + 1)
      );
      await processWatchdogScanJob();

      expect(state.getJobs).toHaveBeenCalledTimes(2);
      expect(state.add).toHaveBeenCalledOnce();
      expect(state.add.mock.calls[0][1].auditRunId).toBe(ids[100]);
      expect(await tx.auditRun.findMany({
        where: { id: { in: ids }, retryCount: { gt: 0 } }, select: { id: true, retryCount: true },
      })).toEqual([{ id: ids[100], retryCount: 1 }]);
    });
  });

  it("two overlapping scans spend n once and use the same retry job id", async () => {
    await withTx(async (tx) => {
      const [id] = await seed(tx, 1, "REFINING");
      let release!: () => void;
      const bothScans = new Promise<void>((resolve) => { release = resolve; });
      state.getJobs.mockImplementation(async () => {
        if (state.getJobs.mock.calls.length === 2) release();
        await bothScans;
        return [];
      });
      await Promise.all([processWatchdogScanJob(), processWatchdogScanJob()]);
      const row = await tx.auditRun.findUniqueOrThrow({ where: { id } });
      expect(row.retryCount).toBe(1);
      expect(state.add.mock.calls.map(([, , options]) => options.jobId)).toEqual([
        `${id}-watchdog-retry-1`, `${id}-watchdog-retry-1`,
      ]);
      expect(state.redis.eval).toHaveBeenCalledOnce();
    });
  });

  it("counts an accepted retry even if the worker already touched updatedAt", async () => {
    await withTx(async (tx) => {
      const [id] = await seed(tx, 1, "PENDING");
      state.add.mockImplementationOnce(async () => {
        await tx.auditRun.update({ where: { id }, data: { updatedAt: new Date() } });
      });
      await processWatchdogScanJob();
      expect(state.add.mock.calls[0][2].jobId).toBe(`${id}-watchdog-retry-1`);
      expect(await tx.auditRun.findUniqueOrThrow({ where: { id } })).toMatchObject({ retryCount: 1 });
      expect(state.redis.eval).toHaveBeenCalledOnce();
    });
  });

  it("does not fail a source that reconnected after the candidate page was read", async () => {
    await withTx(async (tx) => {
      const [id] = await seed(tx, 1, "RUNNING");
      await tx.project.update({ where: { id }, data: { disconnectedAt: new Date() } });
      state.afterRead.mockImplementationOnce(() =>
        tx.project.update({ where: { id }, data: { disconnectedAt: null } })
      );
      await processWatchdogScanJob();
      expect(await tx.auditRun.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: "RUNNING", retryCount: 0, failedPhase: null,
      });
      expect(state.add).not.toHaveBeenCalled();
      expect(state.redis.del).not.toHaveBeenCalled();
    });
  });

  it.each(["CANCELED", "COMPLETED", "FAILED", "REFINING"] as const)(
    "a concurrent change to %s wins over a retry still being enqueued", async (status) => {
      await withTx(async (tx) => {
        const [id] = await seed(tx, 1, "RUNNING");
        state.add.mockImplementationOnce(async () => {
          await tx.auditRun.update({ where: { id }, data: { status } });
        });
        await processWatchdogScanJob();
        expect(state.add).toHaveBeenCalledOnce();
        expect(await tx.auditRun.findUniqueOrThrow({ where: { id } })).toMatchObject({ status, retryCount: 0 });
        expect(state.redis.eval).not.toHaveBeenCalled();
        expect(state.redis.del).not.toHaveBeenCalled();
      });
    }
  );

  it("does not fail a checklist that reached its approval wait during the queue check", async () => {
    await withTx(async (tx) => {
      const [id] = await seed(tx, 1, "PREPARING_CHECKLIST");
      await tx.auditRun.update({ where: { id }, data: { retryCount: 3 } });
      state.getJobs.mockImplementationOnce(async () => {
        await tx.auditRun.update({ where: { id }, data: { status: "AWAITING_CHECKLIST_APPROVAL" } });
        return [];
      });
      await processWatchdogScanJob();
      expect(await tx.auditRun.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: "AWAITING_CHECKLIST_APPROVAL", retryCount: 3, failedPhase: null,
      });
    });
  });
});
