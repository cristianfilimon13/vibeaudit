// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";

import { nestedJson, STACK_BREAKING_DEPTH } from "@tests/helpers/deep-json";
import { REDIS_TIMEOUT_MS } from "@/lib/with-timeout";

/**
 * A canceled run leaves its queue entries behind.
 *
 * The audit worker's terminal-status guard catches them at job start, so nothing
 * runs — but the entries still occupy the queue, and the watchdog can have added
 * duplicates of its own (`<runId>-watchdog-retry-N`). A production run
 * (2026-08-20) had exactly that shape: canceled, yet re-delivered afterwards.
 * Drop them at cancel time.
 */

const auditQueue = vi.hoisted(() => ({ getJobs: vi.fn(), getRanges: vi.fn() }));
const cloneQueue = vi.hoisted(() => ({ getJobs: vi.fn(), getRanges: vi.fn() }));
const graphQueue = vi.hoisted(() => ({ getJobs: vi.fn(), getRanges: vi.fn() }));
const promptQueue = vi.hoisted(() => ({ getJobs: vi.fn(), getRanges: vi.fn() }));

vi.mock("@/lib/queue/audit-queue", () => ({ getAuditQueue: () => auditQueue }));
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => cloneQueue,
}));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => graphQueue,
}));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => promptQueue,
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const env = vi.hoisted(() => ({
  QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  QUEUE_SIGNING_ENFORCE: false,
}));
vi.mock("@/lib/env", () => ({ validateEnv: () => env }));

// The real implementation runs; the spy records which project the sweep names.
const leaveIndexingAtRestSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/project-at-rest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queue/project-at-rest")>();
  leaveIndexingAtRestSpy.mockImplementation(actual.leaveIndexingAtRest);
  return { ...actual, leaveIndexingAtRest: leaveIndexingAtRestSpy };
});

// One project row, so a test reads the status a write left behind.
const projectRow = vi.hoisted(() => ({ id: "p1", repoStatus: "INDEXING" as string }));
const mockProjectUpdateMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: { project: { updateMany: (...a: unknown[]) => mockProjectUpdateMany(...a) } },
}));

async function applyProjectUpdateMany(args: {
  where: { id: string; repoStatus?: string };
  data: { repoStatus: string };
}): Promise<{ count: number }> {
  if (args.where.id !== projectRow.id) return { count: 0 };
  if (args.where.repoStatus && args.where.repoStatus !== projectRow.repoStatus) {
    return { count: 0 };
  }
  projectRow.repoStatus = args.data.repoStatus;
  return { count: 1 };
}

import { hasPendingJobForRun, listQueuedRunIds, removeQueuedJobsForRun } from "@/lib/queue/run-jobs";
import * as projectLock from "@/lib/queue/project-lock";
import { signJobData } from "@/lib/queue/signing";

const job = (auditRunId: string, id: string) => ({
  id,
  data: { auditRunId },
  remove: vi.fn().mockResolvedValue(undefined),
});

beforeEach(() => {
  vi.clearAllMocks();
  env.QUEUE_SIGNING_ENFORCE = false;
  for (const q of [auditQueue, cloneQueue, graphQueue, promptQueue]) {
    q.getJobs.mockResolvedValue([]);
    q.getRanges.mockResolvedValue([]);
  }
  projectRow.repoStatus = "INDEXING";
  mockProjectUpdateMany.mockImplementation(applyProjectUpdateMany);
});

describe("removeQueuedJobsForRun", () => {
  it("removes every pending job belonging to the run", async () => {
    const mine = job("run-1", "run-1");
    const retry = job("run-1", "run-1-watchdog-retry-1");
    auditQueue.getJobs.mockResolvedValue([mine, retry]);

    const removed = await removeQueuedJobsForRun("run-1");

    expect(mine.remove).toHaveBeenCalled();
    expect(retry.remove).toHaveBeenCalled();
    expect(removed).toBe(2);
  });

  it("leaves other runs' jobs alone", async () => {
    const mine = job("run-1", "run-1");
    const other = job("run-2", "run-2");
    auditQueue.getJobs.mockResolvedValue([mine, other]);

    await removeQueuedJobsForRun("run-1");

    expect(mine.remove).toHaveBeenCalled();
    expect(other.remove).not.toHaveBeenCalled();
  });

  it("sweeps the provisioning queues too", async () => {
    // A run canceled in PREPARING_CLONE has its entry in repo-clone, not audit.
    const cloneJob = job("run-1", "clone-1");
    cloneQueue.getJobs.mockResolvedValue([cloneJob]);

    await removeQueuedJobsForRun("run-1");

    expect(cloneJob.remove).toHaveBeenCalled();
  });

  it.each([["clone", cloneQueue], ["prompts", promptQueue], ["audit", auditQueue]] as const)(
    "recovers under a fresh owner before removing the last deferred %s job",
    async (_phase, queue) => {
      const deferred = job("run-1", "deferred");
      queue.getJobs.mockResolvedValue([deferred]);
      const lock = vi.spyOn(projectLock, "acquireProjectLock");
      try {
        lock.mockResolvedValueOnce({ held: false, signal: new AbortController().signal, release: vi.fn() });
        expect(await removeQueuedJobsForRun("run-1", "p1")).toBe(0);
        expect(deferred.remove).not.toHaveBeenCalled();

        expect(await removeQueuedJobsForRun("run-1", "p1")).toBe(1);
        expect(lock).toHaveBeenLastCalledWith("p1");
        expect(lock.mock.invocationCallOrder[1]).toBeLessThan(deferred.remove.mock.invocationCallOrder[0]);
      } finally {
        lock.mockRestore();
      }
    }
  );

  it("never touches an active job", async () => {
    // Removing a job the worker is currently processing corrupts its lock. The
    // in-flight one is stopped by the cancellation signal instead.
    await removeQueuedJobsForRun("run-1");

    for (const q of [auditQueue, cloneQueue, graphQueue, promptQueue]) {
      const states = q.getJobs.mock.calls[0][0] as string[];
      expect(states).not.toContain("active");
    }
  });

  it("keeps going when one job removal fails", async () => {
    const stubborn = job("run-1", "a");
    stubborn.remove.mockRejectedValue(new Error("lock held"));
    const fine = job("run-1", "b");
    auditQueue.getJobs.mockResolvedValue([stubborn, fine]);

    const removed = await removeQueuedJobsForRun("run-1");

    expect(fine.remove).toHaveBeenCalled();
    expect(removed).toBe(1);
  });

  it("survives a queue that cannot be reached", async () => {
    // Cancel is a user action — it must succeed even if Redis is having a moment.
    auditQueue.getJobs.mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(0);
  });

  it.each(["getJobs", "remove"])("returns after a bounded wait for a stalled %s", async (step) => {
    vi.useFakeTimers();
    try {
      const queued = job("run-1", "queued");
      auditQueue.getJobs.mockResolvedValue([queued]);
      (step === "getJobs" ? auditQueue.getJobs : queued.remove)
        .mockReturnValueOnce(new Promise(() => {}));
      const done = vi.fn();
      const sweep = removeQueuedJobsForRun("run-1").then(done);
      await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);
      expect(done).toHaveBeenCalledExactlyOnceWith(0);
      await sweep;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a late index removal to succeed before reacquiring ownership for cleanup", async () => {
    vi.useFakeTimers();
    const acquire = vi.spyOn(projectLock, "acquireProjectLock");
    try {
      const index = { ...job("run-1", "index"), data: { auditRunId: "run-1", projectId: "p1" } };
      let removed!: () => void;
      index.remove.mockReturnValueOnce(new Promise<void>((resolve) => { removed = resolve; }));
      graphQueue.getJobs.mockResolvedValueOnce([index]);
      const done = vi.fn();
      const sweep = removeQueuedJobsForRun("run-1").then(done);
      await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);
      expect(done).toHaveBeenCalledExactlyOnceWith(0);
      await sweep;
      expect(acquire).toHaveBeenCalledOnce();
      expect(projectRow.repoStatus).toBe("INDEXING");
      expect(leaveIndexingAtRestSpy).not.toHaveBeenCalled();
      removed();
      await vi.advanceTimersByTimeAsync(0);
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(projectRow.repoStatus).toBe("READY");
    } finally {
      acquire.mockRestore();
      vi.useRealTimers();
    }
  });

  // The clone worker sets INDEXING before it queues the index job. A cancel that
  // removes that job leaves no worker to end the step, so the sweep itself puts
  // the project back at rest.
  it("keeps the index job queued when the clone still owns the handoff", async () => {
    const indexJob = { ...job("run-1", "index-1"), data: { auditRunId: "run-1", projectId: "p1" } };
    graphQueue.getJobs.mockResolvedValue([indexJob]);
    const release = vi.fn(async () => {});
    const lock = vi.spyOn(projectLock, "acquireProjectLock").mockResolvedValueOnce({
      held: false, signal: new AbortController().signal, release,
    });
    try {
      await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(0);
      expect(lock).toHaveBeenCalledExactlyOnceWith("p1");
      expect(release).toHaveBeenCalledOnce();
      expect(indexJob.remove).not.toHaveBeenCalled();
      expect(leaveIndexingAtRestSpy).not.toHaveBeenCalled();
    } finally {
      lock.mockRestore();
    }
  });

  it("leaves the project at rest when it removes the run's queued index job", async () => {
    const indexJob = { ...job("run-1", "index-1"), data: { auditRunId: "run-1", projectId: "p1" } };
    graphQueue.getJobs.mockResolvedValue([indexJob]);
    // A removed job leaves the queue.
    indexJob.remove.mockImplementation(async () => {
      graphQueue.getJobs.mockResolvedValue([]);
    });

    await removeQueuedJobsForRun("run-1");

    expect(indexJob.remove).toHaveBeenCalled();
    expect(projectRow.repoStatus).toBe("READY");
  });

  // A job that became active cannot be removed, and a manual graph retry can run
  // for the same project. That indexer owns INDEXING and ends it itself.
  it("keeps INDEXING when another index job of the project is still running", async () => {
    const indexJob = { ...job("run-1", "index-1"), data: { auditRunId: "run-1", projectId: "p1" } };
    const running = { id: "index-0", data: { auditRunId: "run-1", projectId: "p1" } };
    graphQueue.getJobs.mockImplementation(async (states: string[]) => [
      ...(states.includes("waiting") && !indexJob.remove.mock.calls.length ? [indexJob] : []),
      ...(states.includes("active") ? [running] : []),
    ]);

    await removeQueuedJobsForRun("run-1");

    expect(indexJob.remove).toHaveBeenCalled();
    expect(projectRow.repoStatus).toBe("INDEXING");
  });

  it("keeps the project status when the removed job is not an index job", async () => {
    auditQueue.getJobs.mockResolvedValue([
      { ...job("run-1", "run-1"), data: { auditRunId: "run-1", projectId: "p1" } },
    ]);

    await removeQueuedJobsForRun("run-1");

    expect(projectRow.repoStatus).toBe("INDEXING");
  });

  it("keeps a project that already left INDEXING", async () => {
    projectRow.repoStatus = "FAILED";
    graphQueue.getJobs.mockResolvedValue([
      { ...job("run-1", "index-1"), data: { auditRunId: "run-1", projectId: "p1" } },
    ]);

    await removeQueuedJobsForRun("run-1");

    expect(projectRow.repoStatus).toBe("FAILED");
  });

  it("still succeeds when the project write fails", async () => {
    mockProjectUpdateMany.mockRejectedValue(new Error("db down"));
    graphQueue.getJobs.mockResolvedValue([
      { ...job("run-1", "index-1"), data: { auditRunId: "run-1", projectId: "p1" } },
    ]);

    await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(1);
  });
});

describe("listQueuedRunIds", () => {
  it.each([false, true])("rejects a snapshot when cancellation skips job 101 (replacement: %s)", async (replace) => {
    const waiting = Array.from({ length: 101 }, (_, i) => job(`run-${i}`, String(i)));
    auditQueue.getRanges.mockImplementation(async (_states, start, end) =>
      waiting.slice(start, end + 1).map(({ id }) => id)
    );
    auditQueue.getJobs.mockImplementation(async (_states, start: number, end: number) => {
      const page = waiting.slice(start, end + 1);
      if (start === 0) {
        waiting.shift();
        if (replace) waiting.push(job("replacement", "new"));
      }
      return page;
    });

    await expect(listQueuedRunIds()).rejects.toThrow("Queue changed during pending-job probe");
    expect(waiting.some((item) => item.data.auditRunId === "run-100")).toBe(true);
  });

  it("keeps earlier pages and reads the other queues when a page hangs", async () => {
    vi.useFakeTimers();
    try {
      auditQueue.getJobs
        .mockResolvedValueOnce(Array.from({ length: 100 }, () => job("earlier", "one")))
        .mockReturnValueOnce(new Promise(() => {}));
      promptQueue.getJobs.mockResolvedValueOnce([job("later", "two")]);
      const pending = listQueuedRunIds();
      await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);
      expect(promptQueue.getJobs).toHaveBeenCalledOnce();
      await expect(pending).resolves.toEqual(new Set(["earlier", "later"]));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses inclusive pages per state, ignores active jobs, and continues past a mixed full page", async () => {
    const mixed = Array.from({ length: 130 }, (_, i) => job(`run-${i}`, String(i)));
    auditQueue.getRanges.mockResolvedValueOnce(mixed.map(({ id }) => id));
    auditQueue.getJobs.mockResolvedValueOnce(mixed).mockResolvedValueOnce([job("last", "tail")]);
    graphQueue.getJobs.mockResolvedValueOnce([job("last", "also"), { data: {} }, null, { data: { auditRunId: 12 } }]);
    const ids = await listQueuedRunIds();
    expect(ids).toEqual(new Set([...mixed.map((item) => item.data.auditRunId), "last"]));
    const states = ["waiting", "delayed", "prioritized", "paused"];
    expect(auditQueue.getJobs.mock.calls).toEqual([[states, 0, 99], [states, 100, 199]]);
    expect(auditQueue.getRanges.mock.calls).toEqual([[states, 0, 99]]);
    for (const q of [cloneQueue, graphQueue, promptQueue]) {
      expect(q.getJobs.mock.calls).toEqual([[states, 0, 99]]);
      expect(q.getRanges).not.toHaveBeenCalled();
    }
  });

  it("keeps earlier pages and scans later queues on failure, trusting only signed data", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    const signed = (queueName: string, id: string) => ({
      name: "retry", queueName, data: signJobData(queueName, "retry", { auditRunId: id }),
    });
    auditQueue.getJobs.mockResolvedValueOnce([
      ...Array.from({ length: 99 }, () => job("forged", "bad")),
      signed("audit-runs", "first"),
    ]).mockRejectedValueOnce(new Error("connection lost"));
    cloneQueue.getJobs.mockResolvedValueOnce([
      job("invalid", "bad"), signed("repo-clone", "second"),
    ]);
    await expect(listQueuedRunIds()).resolves.toEqual(new Set(["first", "second"]));
    expect(auditQueue.getJobs).toHaveBeenCalledTimes(2);
    expect(promptQueue.getJobs).toHaveBeenCalledOnce();
  });
});

describe("hasPendingJobForRun", () => {
  it("is true when the run still has a queued job waiting for a free worker", async () => {
    auditQueue.getJobs.mockResolvedValue([job("run-1", "run-1")]);

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(true);
  });

  it("is false when only other runs are queued", async () => {
    auditQueue.getJobs.mockResolvedValue([job("run-2", "run-2")]);

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(false);
  });

  it("reports no pending job when the queue is unreachable", async () => {
    // Fail open: an unknown queue state must not block the watchdog from
    // recovering a run that really was dropped.
    auditQueue.getJobs.mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(false);
  });
});

// Job data counts only after the signature verifies, or with enforcement off.
// Someone who can write to Redis can read a real run id from the queued jobs and
// plant a job that names it.
describe("signature trust", () => {
  const forgedIndexJob = () => ({
    id: "forged-index",
    name: "graph-index",
    queueName: "graph-index",
    data: { auditRunId: "run-1", projectId: "p1", __sig: "x" },
    remove: vi.fn().mockResolvedValue(undefined),
  });

  const signedIndexJob = () => ({
    id: "index-1",
    name: "graph-index",
    queueName: "graph-index",
    data: signJobData("graph-index", "graph-index", { auditRunId: "run-1", projectId: "p1" }),
    remove: vi.fn().mockResolvedValue(undefined),
  });

  it("hasPendingJobForRun ignores a forged delayed job when enforcement is on", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    auditQueue.getJobs.mockResolvedValue([
      {
        id: "forged",
        name: "audit-run",
        queueName: "audit-runs",
        data: { auditRunId: "run-1", __sig: "x" },
        remove: vi.fn(),
      },
    ]);

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(false);
  });

  it("hasPendingJobForRun counts a validly signed job when enforcement is on", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    auditQueue.getJobs.mockResolvedValue([
      {
        id: "run-1",
        name: "audit-run",
        queueName: "audit-runs",
        data: signJobData("audit-runs", "audit-run", { auditRunId: "run-1" }),
        remove: vi.fn(),
      },
    ]);

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(true);
  });

  it("the cancel sweep removes a forged index job but never uses its projectId", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    const forged = forgedIndexJob();
    graphQueue.getJobs.mockResolvedValue([forged]);

    await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(1);

    expect(forged.remove).toHaveBeenCalled();
    expect(leaveIndexingAtRestSpy).not.toHaveBeenCalled();
    expect(projectRow.repoStatus).toBe("INDEXING");
  });

  it("the cancel sweep leaves the project at rest for a validly signed index job", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    const signed = signedIndexJob();
    graphQueue.getJobs.mockResolvedValue([signed]);
    signed.remove.mockImplementation(async () => {
      graphQueue.getJobs.mockResolvedValue([]);
    });

    await removeQueuedJobsForRun("run-1");

    expect(signed.remove).toHaveBeenCalled();
    expect(leaveIndexingAtRestSpy).toHaveBeenCalledWith("p1");
    expect(projectRow.repoStatus).toBe("READY");
  });

  // Data nested past the depth limit reads as not signed. The probe and the
  // sweep move on to the next job; they do not give up on the whole queue.
  const deepJob = (id: string, queueName: string, name: string) => ({
    id,
    name,
    queueName,
    data: {
      auditRunId: "run-1",
      projectId: "p1",
      n: nestedJson(STACK_BREAKING_DEPTH),
      __sig: "a".repeat(64),
    },
    remove: vi.fn().mockResolvedValue(undefined),
  });

  it("hasPendingJobForRun looks past a deeply nested job to a valid one", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    auditQueue.getJobs.mockResolvedValue([
      deepJob("deep", "audit-runs", "audit-run"),
      {
        id: "run-1",
        name: "audit-run",
        queueName: "audit-runs",
        data: signJobData("audit-runs", "audit-run", { auditRunId: "run-1" }),
        remove: vi.fn(),
      },
    ]);

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(true);
  });

  it("the cancel sweep keeps removing after a deeply nested index job", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    const deep = deepJob("deep-index", "graph-index", "graph-index");
    const next = signedIndexJob();
    graphQueue.getJobs.mockResolvedValue([deep, next]);

    await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(2);

    expect(deep.remove).toHaveBeenCalled();
    expect(next.remove).toHaveBeenCalled();
  });

  it("with enforcement off the sweep still uses the projectId, as before", async () => {
    const forged = forgedIndexJob();
    graphQueue.getJobs.mockResolvedValue([forged]);
    forged.remove.mockImplementation(async () => {
      graphQueue.getJobs.mockResolvedValue([]);
    });

    await removeQueuedJobsForRun("run-1");

    expect(leaveIndexingAtRestSpy).toHaveBeenCalledWith("p1");
    expect(projectRow.repoStatus).toBe("READY");
  });
});
