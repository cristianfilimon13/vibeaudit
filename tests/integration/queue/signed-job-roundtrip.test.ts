import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The producers sign a job when the web or a worker adds it; the readers
// (workers, dead-letter, the cancel and watchdog sweeps) check it when they
// take it back from Redis. Each side has its own tests against the other's
// output built by hand. These run the real producers into an in-memory queue,
// read the jobs back as Redis returns them, and feed them to the real readers.

type StoredJob = {
  id: string;
  name: string;
  queueName: string;
  data: Record<string, unknown>;
  attemptsMade: number;
  opts: { attempts: number };
  remove: () => Promise<void>;
};

const store = vi.hoisted(() => ({
  jobs: new Map<string, StoredJob[]>(),
  schedulers: new Map<string, { name: string; data: Record<string, unknown> }>(),
  nextId: 0,
}));

vi.mock("bullmq", () => {
  class Queue {
    constructor(
      public readonly name: string,
      public readonly options: Record<string, unknown> = {}
    ) {}

    async add(name: string, data: unknown) {
      const jobs = store.jobs.get(this.name) ?? [];
      const job: StoredJob = {
        id: `job-${++store.nextId}`,
        name,
        queueName: this.name,
        // Redis keeps the job as JSON: a reader never sees the producer's object.
        data: JSON.parse(JSON.stringify(data)),
        attemptsMade: 1,
        opts: { attempts: 1 },
        remove: async () => {
          store.jobs.set(
            this.name,
            (store.jobs.get(this.name) ?? []).filter((kept) => kept !== job)
          );
        },
      };
      store.jobs.set(this.name, [...jobs, job]);
      return job;
    }

    async getJobs() {
      return store.jobs.get(this.name) ?? [];
    }

    async upsertJobScheduler(
      _id: string,
      _repeat: unknown,
      template: { name: string; data: unknown }
    ) {
      store.schedulers.set(this.name, {
        name: template.name,
        data: JSON.parse(JSON.stringify(template.data)),
      });
    }
  }

  return { Queue };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({}),
}));

const env = vi.hoisted(() => ({
  QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  QUEUE_SIGNING_ENFORCE: true,
}));
vi.mock("@/lib/env", () => ({ validateEnv: () => env }));

const mockRunFindUnique = vi.hoisted(() => vi.fn());
const mockRunUpdateMany = vi.hoisted(() => vi.fn());
const mockProjectUpdateMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...a: unknown[]) => mockRunFindUnique(...a),
      updateMany: (...a: unknown[]) => mockRunUpdateMany(...a),
    },
    project: {
      updateMany: (...a: unknown[]) => mockProjectUpdateMany(...a),
    },
  },
}));

const logWarn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({
  log: { warn: logWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { getAuditQueue } from "@/lib/queue/audit-queue";
import { handleDeadLetteredJob } from "@/lib/queue/dead-letter";
import { getGraphIndexQueue } from "@/lib/queue/graph-index-queue";
import { enqueueManualClone, getRepoCloneQueue } from "@/lib/queue/repo-clone-queue";
import { addRetentionJob } from "@/lib/queue/retention-queue";
import { hasPendingJobForRun, removeQueuedJobsForRun } from "@/lib/queue/run-jobs";
import { enqueueSigned, readSignedJobData } from "@/lib/queue/signing";
import { addWatchdogScanJob } from "@/lib/queue/watchdog-queue";

/** The only job in `queue`, as a worker would take it. */
function onlyJob(queue: string): StoredJob {
  const jobs = store.jobs.get(queue) ?? [];
  expect(jobs).toHaveLength(1);
  return jobs[0];
}

/** Writes a copy of `job` into another queue, as anyone with Redis access can. */
function copyInto(queue: string, job: StoredJob): StoredJob {
  const copy: StoredJob = {
    ...job,
    id: `forged-${++store.nextId}`,
    queueName: queue,
    remove: async () => {
      store.jobs.set(
        queue,
        (store.jobs.get(queue) ?? []).filter((kept) => kept !== copy)
      );
    },
  };
  store.jobs.set(queue, [...(store.jobs.get(queue) ?? []), copy]);
  return copy;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.jobs.clear();
  store.schedulers.clear();
  env.QUEUE_SIGNING_ENFORCE = true;
  mockRunFindUnique.mockResolvedValue({
    project: { id: "project-1", disconnectedAt: null },
  });
  mockRunUpdateMany.mockResolvedValue({ count: 1 });
  mockProjectUpdateMany.mockResolvedValue({ count: 1 });
});

describe("a signed job from producer to reader, enforcement on", () => {
  it("the clone worker reads the manual clone job the web enqueued", async () => {
    await enqueueManualClone("project-1");

    expect(readSignedJobData(onlyJob("repo-clone"), "RepoCloneWorker")).toEqual({
      projectId: "project-1",
    });
  });

  it("a clone payload copied into prompt-generation is refused with queue_job_unsigned", async () => {
    await enqueueManualClone("project-1");
    const copy = copyInto("prompt-generation", onlyJob("repo-clone"));

    expect(() => readSignedJobData(copy, "PromptGenerationWorker")).toThrow(
      "queue_job_unsigned"
    );
  });

  it("the audit worker reads a job enqueued through the guarded audit queue", async () => {
    await enqueueSigned(getAuditQueue(), "audit-run-1", { auditRunId: "run-1" });

    expect(readSignedJobData(onlyJob("audit-runs"), "AuditWorker")).toEqual(
      expect.objectContaining({ auditRunId: "run-1" })
    );
  });

  it("the worker reads the watchdog and retention jobs its schedulers create", async () => {
    await addWatchdogScanJob();
    await addRetentionJob();

    for (const [queueName, expected] of [
      ["watchdog", { scan: true }],
      ["retention", { sweep: true }],
    ] as const) {
      const template = store.schedulers.get(queueName);
      expect(template).toBeDefined();
      const job = { id: `repeat:${queueName}`, queueName, ...template! };
      expect(readSignedJobData(job, "SchedulerWorker")).toEqual(expected);
    }
  });
});

describe("the dead-letter path on a produced job, enforcement on", () => {
  it("marks the run FAILED when its own audit job dead-letters", async () => {
    await enqueueSigned(getAuditQueue(), "audit-run-1", { auditRunId: "run-1" });

    await handleDeadLetteredJob({
      job: onlyJob("audit-runs") as unknown as Job,
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("boom"),
    });

    expect(mockRunUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockRunUpdateMany.mock.calls[0][0].where.id).toBe("run-1");
    expect(logWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ auditRunId: "run-1", signatureValid: true })
    );
  });

  it("leaves the run alone when a copy of its audit job dead-letters on another queue", async () => {
    await enqueueSigned(getAuditQueue(), "audit-run-1", { auditRunId: "run-1" });
    const copy = copyInto("repo-clone", onlyJob("audit-runs"));

    await handleDeadLetteredJob({
      job: copy as unknown as Job,
      queue: "repo-clone",
      failedPhase: "CLONE",
      error: new Error("boom"),
    });

    expect(mockRunUpdateMany).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ auditRunId: null, signatureValid: false })
    );
  });
});

describe("the watchdog and cancel sweeps on produced jobs, enforcement on", () => {
  it("counts the run's own queued audit job as pending", async () => {
    await enqueueSigned(getAuditQueue(), "audit-run-1", { auditRunId: "run-1" });

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(true);
  });

  it("does not count a copy of the run's job written into another queue", async () => {
    await enqueueSigned(getAuditQueue(), "audit-run-1", { auditRunId: "run-1" });
    copyInto("prompt-generation", onlyJob("audit-runs"));
    await onlyJob("audit-runs").remove();

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(false);
  });

  it("cancel ends the index step of the project its own index job names", async () => {
    await enqueueSigned(getGraphIndexQueue(), "index", {
      projectId: "project-1",
      auditRunId: "run-1",
    });

    await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(1);
    expect(store.jobs.get("graph-index")).toEqual([]);
    expect(mockProjectUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockProjectUpdateMany.mock.calls[0][0].where.id).toBe("project-1");
  });

  it("cancel removes a copied index job but never uses its projectId", async () => {
    await enqueueSigned(getRepoCloneQueue(), "clone", {
      projectId: "project-1",
      auditRunId: "run-1",
    });
    const copy = copyInto("graph-index", onlyJob("repo-clone"));

    await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(2);
    expect(store.jobs.get("graph-index")).not.toContain(copy);
    expect(mockProjectUpdateMany).not.toHaveBeenCalled();
  });
});
