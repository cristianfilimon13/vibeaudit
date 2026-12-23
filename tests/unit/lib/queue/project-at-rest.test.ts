// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";

import { nestedJson, STACK_BREAKING_DEPTH } from "@tests/helpers/deep-json";

/**
 * A cancel ends an index step by putting the project back at rest: INDEXING
 * goes back to READY. Only the last owner of the step may write that. Another
 * graph-index job of the same project, running or queued, still owns INDEXING
 * and ends it itself; a READY written under it would release the project lock
 * that the graph freshness check and the graph retry route read.
 */

// One project row, so a test reads the status a write left behind.
const projectRow = vi.hoisted(() => ({ id: "p1", repoStatus: "INDEXING" as string }));
const mockProjectUpdateMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: { project: { updateMany: (...a: unknown[]) => mockProjectUpdateMany(...a) } },
}));

type QueuedJob = {
  id: string;
  name?: string;
  queueName?: string;
  state: string;
  data: { projectId?: string; __sig?: string; n?: unknown };
  progress?: unknown;
};
const indexJobs = vi.hoisted(() => [] as QueuedJob[]);
const graphQueue = vi.hoisted(() => ({
  // BullMQ returns only the jobs in the states the caller asks for.
  getJobs: vi.fn(async (states: string[]) => indexJobs.filter((job) => states.includes(job.state))),
}));
vi.mock("@/lib/queue/graph-index-queue", () => ({ getGraphIndexQueue: () => graphQueue }));

const env = vi.hoisted(() => ({
  QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  QUEUE_SIGNING_ENFORCE: false,
}));
vi.mock("@/lib/env", () => ({ validateEnv: () => env }));

import { leaveIndexingAtRest, REFUSED_INDEX_ENTRY } from "@/lib/queue/project-at-rest";
import { signJobData } from "@/lib/queue/signing";

beforeEach(() => {
  vi.clearAllMocks();
  env.QUEUE_SIGNING_ENFORCE = false;
  indexJobs.length = 0;
  projectRow.repoStatus = "INDEXING";
  mockProjectUpdateMany.mockImplementation(
    async ({ where, data }: { where: { id: string; repoStatus: string }; data: { repoStatus: string } }) => {
      if (where.id !== projectRow.id || where.repoStatus !== projectRow.repoStatus) {
        return { count: 0 };
      }
      projectRow.repoStatus = data.repoStatus;
      return { count: 1 };
    }
  );
});

describe("leaveIndexingAtRest", () => {
  it("bounds a stalled queue read without clearing an uncertain owner", async () => {
    vi.useFakeTimers();
    try {
      graphQueue.getJobs.mockReturnValueOnce(new Promise(() => {}));
      const cleanup = expect(leaveIndexingAtRest("p1")).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(5_000);
      await cleanup;
      expect(projectRow.repoStatus).toBe("INDEXING");
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);

  it("no other index step: INDEXING goes back to READY", async () => {
    await leaveIndexingAtRest("p1");

    expect(projectRow.repoStatus).toBe("READY");
  });

  it.each(["active", "waiting", "delayed", "prioritized", "paused"])(
    "an index job of the project in state %s still owns the step: INDEXING stays",
    async (state) => {
      indexJobs.push({ id: "other-index", state, data: { projectId: "p1" } });

      await leaveIndexingAtRest("p1");

      expect(projectRow.repoStatus).toBe("INDEXING");
    }
  );

  it("the caller's own job does not count", async () => {
    indexJobs.push({ id: "job-1", state: "active", data: { projectId: "p1" } });

    await leaveIndexingAtRest("p1", { exceptJobId: "job-1" });

    expect(projectRow.repoStatus).toBe("READY");
  });

  it("an active index job whose entry was refused owns no step", async () => {
    indexJobs.push({
      id: "refused-index",
      state: "active",
      data: { projectId: "p1" },
      progress: REFUSED_INDEX_ENTRY,
    });

    await leaveIndexingAtRest("p1");

    expect(projectRow.repoStatus).toBe("READY");
  });

  it("an index job of another project does not hold this one", async () => {
    indexJobs.push({ id: "other-index", state: "active", data: { projectId: "p2" } });

    await leaveIndexingAtRest("p1");

    expect(projectRow.repoStatus).toBe("READY");
  });

  it("a queue it cannot read keeps INDEXING and fails loudly", async () => {
    graphQueue.getJobs.mockRejectedValueOnce(new Error("redis down"));

    await expect(leaveIndexingAtRest("p1")).rejects.toThrow("redis down");
    expect(projectRow.repoStatus).toBe("INDEXING");
  });
});

// Job data counts only after the signature verifies, or with enforcement off. A
// forged index job that names the project must not hold it in INDEXING.
describe("leaveIndexingAtRest — signature trust", () => {
  const forgedIndexJob = (): QueuedJob => ({
    id: "forged-index",
    name: "graph-index",
    queueName: "graph-index",
    state: "delayed",
    data: { projectId: "p1", __sig: "x" },
  });

  it("enforce on, the only index job left has an invalid signature: READY", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    indexJobs.push(forgedIndexJob());

    await leaveIndexingAtRest("p1");

    expect(projectRow.repoStatus).toBe("READY");
  });

  it("enforce on, the only index job left is nested past the depth limit: READY", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    indexJobs.push({
      id: "deep-index",
      name: "graph-index",
      queueName: "graph-index",
      state: "delayed",
      data: { projectId: "p1", n: nestedJson(STACK_BREAKING_DEPTH), __sig: "a".repeat(64) },
    });

    await leaveIndexingAtRest("p1");

    expect(projectRow.repoStatus).toBe("READY");
  });

  it("enforce on, a validly signed index job of the project: INDEXING stays", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    indexJobs.push({
      id: "other-index",
      name: "graph-index",
      queueName: "graph-index",
      state: "delayed",
      data: signJobData("graph-index", "graph-index", { projectId: "p1" }),
    });

    await leaveIndexingAtRest("p1");

    expect(projectRow.repoStatus).toBe("INDEXING");
  });

  it("enforce off, an index job with an invalid signature still holds INDEXING, as before", async () => {
    indexJobs.push(forgedIndexJob());

    await leaveIndexingAtRest("p1");

    expect(projectRow.repoStatus).toBe("INDEXING");
  });
});
