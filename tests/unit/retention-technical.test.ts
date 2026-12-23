import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Prisma } from "@/generated/prisma";

// Technical-artifact retention sweeps. Each acts only on size-driven rows
// past its window (90d toolCallsJson, 30d webhook_deliveries, 14d idle clone dirs)
// and never deletes a business entity. We mock Prisma + the repo-manager fs/Redis
// helpers to assert the window predicates and that only eligible rows/dirs are swept.


const acquireLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/project-lock", () => ({ acquireProjectLock: acquireLock }));
const releaseProject = vi.fn();
const projectSignal = new AbortController().signal;
beforeEach(() => {
  acquireLock.mockResolvedValue({ held: true, release: releaseProject, signal: projectSignal });
});

const mockAuditResultUpdateMany = vi.hoisted(() => vi.fn());
const mockWebhookDeleteMany = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectCount = vi.hoisted(() => vi.fn().mockResolvedValue(1));
const mockProjectFindMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditResult: { updateMany: (...a: unknown[]) => mockAuditResultUpdateMany(...a) },
    webhookDelivery: { deleteMany: (...a: unknown[]) => mockWebhookDeleteMany(...a) },
    project: { count: mockProjectCount, findFirst: mockProjectFindFirst, findMany: mockProjectFindMany },
  },
}));

const mockRemoveLocalClone = vi.hoisted(() => vi.fn());
const mockClearMarkers = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-manager", () => ({
  removeLocalClone: (...a: unknown[]) => mockRemoveLocalClone(...a),
  clearProjectCloneMarkers: (...a: unknown[]) => mockClearMarkers(...a),
}));
// Filesystem projects lose their working copy, never their source.
// The path points into a real temp dir so the test sees the actual delete.
const fsCopyState = vi.hoisted(() => ({ base: "" }));
vi.mock("@/lib/repo/fs-working-copy", () => ({
  getFsWorkingCopyPath: (id: string) => `${fsCopyState.base}/fs/${id}`,
}));
const mockLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("@/lib/logger", () => ({ log: mockLog }));

import {
  sweepToolCallsJson,
  sweepWebhookDeliveries,
  sweepCloneDirs,
} from "@/lib/retention/technical";

const NOW = new Date("2026-06-23T00:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);

// The graph store path comes from CLONE_BASE_DIR: point it at a temp dir, so
// no sweep in this file can reach a real clone base dir.
let storeBase: string;
beforeEach(async () => {
  vi.clearAllMocks();
  mockProjectFindFirst.mockImplementation(async ({ where }) => {
    const rows = await mockProjectFindMany.mock.results[0].value;
    return rows.find((row: { id: string }) => row.id === where.id);
  });
  storeBase = await mkdtemp(join(tmpdir(), "vibeaudit-retention-store-"));
  vi.stubEnv("CLONE_BASE_DIR", storeBase);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(storeBase, { recursive: true, force: true });
});

/** Create a project's graph store with a db file in it. */
async function seedGraphStore(cloneBase: string, projectId: string): Promise<string> {
  const store = join(cloneBase, "graphs", projectId);
  await mkdir(join(store, "crg"), { recursive: true });
  await writeFile(join(store, "graph.sqlite"), "db");
  return store;
}

describe("sweepToolCallsJson", () => {
  it("nulls toolCallsJson on AuditResults older than 90 days, leaving newer rows", async () => {
    mockAuditResultUpdateMany.mockResolvedValue({ count: 4 });

    const n = await sweepToolCallsJson(NOW);

    expect(n).toBe(4);
    const arg = mockAuditResultUpdateMany.mock.calls[0][0];
    expect(arg.where.createdAt.lt).toEqual(daysAgo(90));
    // Json column: SQL NULL (Prisma.DbNull), not the JSON `null` value.
    expect(arg.where.toolCallsJson).toEqual({ not: Prisma.DbNull });
    expect(arg.data).toEqual({ toolCallsJson: Prisma.DbNull });
  });
});

describe("sweepWebhookDeliveries", () => {
  it("deletes webhook_deliveries older than 30 days", async () => {
    mockWebhookDeleteMany.mockResolvedValue({ count: 9 });

    const n = await sweepWebhookDeliveries(NOW);

    expect(n).toBe(9);
    expect(mockWebhookDeleteMany.mock.calls[0][0].where.receivedAt.lt).toEqual(daysAgo(30));
  });
});

describe("sweepCloneDirs", () => {
  it("rotates the daily cap past projects that stay eligible after cleanup", async () => {
    const candidates = Array.from({ length: 1002 }, (_, i) => ({ id: String(i) }));
    mockProjectCount.mockResolvedValueOnce(candidates.length).mockResolvedValueOnce(candidates.length);
    mockProjectFindMany.mockImplementation(async ({ skip = 0, take }) =>
      candidates.slice(skip, skip + take)
    );
    acquireLock.mockResolvedValue({ held: false, release: releaseProject });

    await sweepCloneDirs(NOW);
    const firstBatch = acquireLock.mock.calls.length;
    await sweepCloneDirs(new Date(NOW.getTime() + 86_400_000));

    expect(firstBatch).toBeLessThanOrEqual(1000);
    expect(acquireLock.mock.calls.length - firstBatch).toBeLessThanOrEqual(1000);
    expect(new Set(acquireLock.mock.calls.map(([id]) => id)).size).toBe(candidates.length);
    const { where, orderBy } = mockProjectFindMany.mock.calls[0][0];
    expect(mockProjectCount).toHaveBeenCalledWith({ where });
    expect(orderBy).toEqual([{ updatedAt: "asc" }, { id: "asc" }]);
  });

  it("leaves a busy checkout and its graph alone, releasing the handle", async () => {
    const store = await seedGraphStore(storeBase, "busy");
    mockProjectFindMany.mockResolvedValue([{ id: "busy", repoType: "github_app" }]);
    acquireLock.mockResolvedValueOnce({ held: false, release: releaseProject });

    expect(await sweepCloneDirs(NOW)).toBe(0);
    expect(mockRemoveLocalClone).not.toHaveBeenCalled();
    expect(mockClearMarkers).not.toHaveBeenCalled();
    await expect(stat(store)).resolves.toBeTruthy();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  it("rechecks eligibility under the lock and releases it even after a removal error", async () => {
    mockProjectFindMany.mockResolvedValue([
      { id: "now-busy", repoType: "github_app" },
      { id: "still-idle", repoType: "github_app" },
    ]);
    mockProjectFindFirst.mockResolvedValueOnce(null);
    mockRemoveLocalClone.mockRejectedValueOnce(new Error("disk offline"));
    await expect(sweepCloneDirs(NOW)).rejects.toThrow("disk offline");
    expect(mockRemoveLocalClone).toHaveBeenCalledExactlyOnceWith("still-idle");
    expect(releaseProject).toHaveBeenCalledTimes(2);
  });

  it("removes a clone dir for every project the (idle-only) query returns", async () => {
    mockProjectFindMany.mockResolvedValue([
      { id: "idle-a", repoType: "github_pat" },
      { id: "idle-b", repoType: "github_app" },
    ]);
    mockRemoveLocalClone.mockResolvedValue(true);

    const removed = await sweepCloneDirs(NOW);

    expect(removed).toBe(2);
    expect(mockRemoveLocalClone).toHaveBeenCalledWith("idle-a");
    expect(mockRemoveLocalClone).toHaveBeenCalledWith("idle-b");
    expect(mockClearMarkers).toHaveBeenCalledWith("idle-a");

    // The WHERE encodes all eligibility: has a run, no active run, and no run
    // touched since the 14-day cutoff (fully idle). Every repo type is eligible
    // (Filesystem projects own a working copy too).
    const where = mockProjectFindMany.mock.calls[0][0].where;
    expect(where.repoType).toBeUndefined();
    expect(mockProjectFindMany.mock.calls[0][0].select).toEqual({ id: true });
    expect(where.auditRuns.none.status.in).toEqual(expect.arrayContaining([
      "RUNNING",
      "AWAITING_CHECKLIST_APPROVAL",
    ]));
    const [deleted, idle] = where.OR;
    expect(deleted.deletedAt).toEqual({ not: null });
    expect(idle.auditRuns.some.deletedAt).toBeNull();
    expect(idle.auditRuns.none.updatedAt.gte).toEqual(daysAgo(14));
    expect(mockProjectFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "idle-a", ...where },
    }));
    expect(releaseProject).toHaveBeenCalledTimes(2);
  });

  it("does not count a dir that no longer exists on disk (removeLocalClone=false)", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: "idle", repoType: "github_pat" }]);
    mockRemoveLocalClone.mockResolvedValue(false); // already gone

    const removed = await sweepCloneDirs(NOW);

    expect(removed).toBe(0);
    // Markers are still cleared even if the dir was already gone.
    expect(mockClearMarkers).toHaveBeenCalledWith("idle");
  });

  it("deletes a github project's graph store together with its clone", async () => {
    const store = await seedGraphStore(storeBase, "idle-gh");
    const other = await seedGraphStore(storeBase, "still-active");
    mockProjectFindMany.mockResolvedValue([{ id: "idle-gh", repoType: "github_app" }]);
    mockRemoveLocalClone.mockResolvedValue(true);

    const removed = await sweepCloneDirs(NOW);

    expect(removed).toBe(1);
    await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
    // Only the swept project's store goes.
    await expect(stat(join(other, "graph.sqlite"))).resolves.toBeTruthy();
  });

  it("deletes the graph store even when the clone was already gone", async () => {
    const store = await seedGraphStore(storeBase, "idle");
    mockProjectFindMany.mockResolvedValue([{ id: "idle", repoType: "github_pat" }]);
    mockRemoveLocalClone.mockResolvedValue(false);

    const removed = await sweepCloneDirs(NOW);

    expect(removed).toBe(0);
    await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("logs a store it cannot delete and sweeps the next project", async () => {
    const store = await seedGraphStore(storeBase, "idle-b");
    mockProjectFindMany.mockResolvedValue([
      // Not a valid project id: the store path refuses it.
      { id: "../escape", repoType: "github_pat" },
      { id: "idle-b", repoType: "github_pat" },
    ]);
    mockRemoveLocalClone.mockResolvedValue(true);

    const removed = await sweepCloneDirs(NOW);

    expect(removed).toBe(2);
    expect(mockLog.warn).toHaveBeenCalledWith(
      "[Retention] Failed to remove graph store",
      expect.objectContaining({ projectId: "../escape" })
    );
    await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
    // Nothing outside the store dir was touched.
    await expect(stat(storeBase)).resolves.toBeTruthy();
  });

  describe("filesystem projects", () => {
    let base: string;

    beforeEach(async () => {
      base = await mkdtemp(join(tmpdir(), "vibeaudit-retention-fs-"));
      fsCopyState.base = base;
      vi.stubEnv("CLONE_BASE_DIR", base);
    });

    afterEach(async () => {
      await rm(base, { recursive: true, force: true });
    });

    it("deletes an idle filesystem project's working copy, not via the clone helpers", async () => {
      const copy = join(base, "fs", "idle-fs");
      await mkdir(join(copy, "src"), { recursive: true });
      await writeFile(join(copy, "index.ts"), "export {};\n");
      const store = await seedGraphStore(base, "idle-fs");
      mockProjectFindMany.mockResolvedValue([{ id: "idle-fs", repoType: "filesystem" }]);

      const removed = await sweepCloneDirs(NOW);

      expect(removed).toBe(1);
      await expect(stat(copy)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
      expect(mockRemoveLocalClone).not.toHaveBeenCalled();
      expect(mockClearMarkers).not.toHaveBeenCalled();
    });

    it("reports a graph store it cannot delete and still sweeps the next project", async () => {
      const lockedStore = await seedGraphStore(base, "locked-fs");
      const openStore = await seedGraphStore(base, "open-fs");
      await mkdir(join(base, "fs", "locked-fs"), { recursive: true });
      await mkdir(join(base, "fs", "open-fs"), { recursive: true });
      // A folder without write permission: its entries cannot be deleted.
      await chmod(lockedStore, 0o500);
      mockProjectFindMany.mockResolvedValue([
        { id: "locked-fs", repoType: "filesystem" },
        { id: "open-fs", repoType: "filesystem" },
      ]);

      try {
        const removed = await sweepCloneDirs(NOW);

        expect(removed).toBe(2);
        await expect(stat(openStore)).rejects.toMatchObject({ code: "ENOENT" });
        expect(mockLog.warn).toHaveBeenCalledWith(
          "[Retention] Failed to remove graph store",
          expect.objectContaining({ projectId: "locked-fs" })
        );
        expect(mockLog.warn).toHaveBeenCalledWith(
          "[Retention] Graph stores left on disk, retried on the next sweep",
          { count: 1 }
        );
      } finally {
        await chmod(lockedStore, 0o700);
      }
    });

    it("does not count a working copy that is already gone", async () => {
      mockProjectFindMany.mockResolvedValue([{ id: "never-copied", repoType: "filesystem" }]);

      const removed = await sweepCloneDirs(NOW);

      expect(removed).toBe(0);
      expect(mockRemoveLocalClone).not.toHaveBeenCalled();
    });

    it("sweeps github clones and filesystem copies in the same pass", async () => {
      await mkdir(join(base, "fs", "idle-fs"), { recursive: true });
      mockProjectFindMany.mockResolvedValue([
        { id: "idle-gh", repoType: "github_pat" },
        { id: "idle-fs", repoType: "filesystem" },
      ]);
      mockRemoveLocalClone.mockResolvedValue(true);

      const removed = await sweepCloneDirs(NOW);

      expect(removed).toBe(2);
      expect(mockRemoveLocalClone).toHaveBeenCalledTimes(1);
      expect(mockRemoveLocalClone).toHaveBeenCalledWith("idle-gh");
    });
  });
});
