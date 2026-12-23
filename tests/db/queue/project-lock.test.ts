import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { withTx, type TxClient } from "../helpers/tx-fixture";
import { dbClient } from "../setup";
import { acquireProjectLock, recoverInterruptedProjectWork } from "@/lib/queue/project-lock";
import { acquireRunLock } from "@/lib/queue/run-lock";

async function seed(tx: TxClient, id: string) {
  const user = await tx.user.create({ data: { email: `lock-${id}@example.com` } });
  await tx.project.create({
    data: { id, userId: user.id, name: id, slug: id, repoPath: "/test/project-lock", repoStatus: "READY" },
  });
  await tx.graphIndexRun.create({
    data: { projectId: id, status: "COMPLETED", triggeredBy: "manual-retry" },
  });
}

it("fences the old session after backend loss, drains the checkout, then admits a new owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "project-lock-"));
  vi.stubEnv("CLONE_BASE_DIR", dir);
  const id = crypto.randomUUID();
  const first = await acquireProjectLock(id);
  try {
    if (!first.held) throw new Error("missing first lock");
    const other = await acquireProjectLock(id);
    expect(other.held).toBe(false);
    await other.release();
    const run = await acquireRunLock(id);
    expect(run.held).toBe(true);
    await run.release();

    const [owner] = await first.db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    // Block an UPDATE on another key in this fixture, then terminate only
    // the backend that we observed waiting. Both transactions roll back.
    await withTx(async (blocker) => {
      await blocker.$executeRaw`SELECT pg_advisory_xact_lock(15003, hashtext(${id}))`;
      const write = first.db.$transaction(async (tx) => {
        await seed(tx, id);
        await tx.$executeRaw`
          UPDATE projects SET "repoStatus" = 'FAILED'
          FROM (SELECT pg_advisory_xact_lock(15003, hashtext(${id}))) AS barrier
          WHERE projects.id = ${id}`;
      });
      const rejected = expect(write).rejects.toThrow();
      await vi.waitFor(async () => {
        const blocked = await dbClient.$queryRaw<{ pid: number }[]>`
          SELECT pid FROM pg_locks
          WHERE pid = ${owner.pid}::integer AND locktype = 'advisory'
            AND classid = 15003 AND NOT granted`;
        expect(blocked).toEqual([owner]);
      });
      await dbClient.$queryRaw`SELECT pg_terminate_backend(${owner.pid}::integer)`;
      await rejected;
    });
    await vi.waitFor(() => expect(first.signal.aborted).toBe(true));
    const draining = await acquireProjectLock(id);
    expect(draining.held).toBe(false);
    await draining.release();
    await expect(first.db.project.updateMany({
      where: { id }, data: { repoStatus: "FAILED" },
    })).rejects.toThrow();
    await first.release();
    const next = await acquireProjectLock(id);
    try {
      if (!next.held) throw new Error("lock leaked");
      await withTx(async (tx) => {
        await seed(tx, id);
        await expect(first.db.graphIndexRun.updateMany({
          where: { projectId: id }, data: { status: "FAILED" },
        })).rejects.toThrow();
        await expect(first.db.project.updateMany({
          where: { id }, data: { promptGenerationStatus: "FAILED" },
        })).rejects.toThrow();
        expect(await tx.project.findUniqueOrThrow({ where: { id }, include: { graphIndexRuns: true } }))
          .toMatchObject({ repoStatus: "READY", promptGenerationStatus: null, graphIndexRuns: [{ status: "COMPLETED" }] });
      }, next.db);
    } finally {
      await next.release();
    }
  } finally {
    await first.release();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it("recovers abandoned generation and inline indexes under a new owner, preserving queued graph work", async () => {
  const id = crypto.randomUUID();
  const owner = await acquireProjectLock(id);
  try {
    if (!owner.held) throw new Error("missing recovery lock");
    await withTx(async (tx) => {
      await seed(tx, id);
      await tx.project.update({ where: { id }, data: {
        repoStatus: "INDEXING", promptGenerationStatus: "GENERATING",
      } });
      const interrupted = await tx.graphIndexRun.create({ data: {
        projectId: id, status: "INDEXING", triggeredBy: "ensure-fresh",
      } });
      await recoverInterruptedProjectWork(tx, id);
      expect(await tx.project.findUniqueOrThrow({ where: { id } })).toMatchObject({
        repoStatus: "READY", promptGenerationStatus: "PENDING",
      });
      expect(await tx.graphIndexRun.findUniqueOrThrow({ where: { id: interrupted.id } }))
        .toMatchObject({ status: "SKIPPED", completedAt: expect.any(Date) });

      await tx.project.update({ where: { id }, data: { repoStatus: "INDEXING" } });
      await tx.graphIndexRun.update({ where: { id: interrupted.id }, data: { status: "INDEXING" } });
      const queued = await tx.graphIndexRun.create({ data: {
        projectId: id, status: "PENDING", triggeredBy: "manual-retry",
      } });
      await recoverInterruptedProjectWork(tx, id);
      expect(await tx.project.findUniqueOrThrow({ where: { id } })).toMatchObject({ repoStatus: "INDEXING" });
      expect(await tx.graphIndexRun.findUniqueOrThrow({ where: { id: queued.id } }))
        .toMatchObject({ status: "PENDING" });
    }, owner.db);
  } finally {
    await owner.release();
  }
});

it("settles a deferred clone and canceled index without touching a live graph job", async () => {
  const id = crypto.randomUUID();
  await withTx(async (tx) => {
    await seed(tx, id);
    await tx.project.update({ where: { id }, data: { repoStatus: "CLONING" } });
    await recoverInterruptedProjectWork(tx, id);
    expect((await tx.project.findUniqueOrThrow({ where: { id } })).repoStatus).toBe("PENDING");

    const run = await tx.auditRun.create({ data: { projectId: id, slug: id, status: "CANCELED" } });
    const interrupted = await tx.graphIndexRun.create({ data: {
      projectId: id, auditRunId: run.id, status: "INDEXING", triggeredBy: "post-clone",
    } });
    const live = await tx.graphIndexRun.create({ data: {
      projectId: id, status: "INDEXING", triggeredBy: "manual-retry",
    } });
    await recoverInterruptedProjectWork(tx, id);
    expect((await tx.graphIndexRun.findUniqueOrThrow({ where: { id: interrupted.id } })).status).toBe("SKIPPED");
    expect((await tx.graphIndexRun.findUniqueOrThrow({ where: { id: live.id } })).status).toBe("INDEXING");
  });
});
