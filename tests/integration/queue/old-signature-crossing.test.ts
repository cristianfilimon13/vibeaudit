// @vitest-environment node

import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";

/**
 * A job that crosses the signature change. The runbook (SELF-HOSTING → Signed
 * queue jobs) promises what happens to a job that the old version signed and
 * that is still queued after the update, with enforcement on, the production
 * default: the worker refuses it, the dead-letter handler leaves its run alone,
 * the watchdog's pending-job probe does not count it, so the watchdog recovers
 * the run, and the at-rest step of the graph index and the cancel sweep never
 * read its project. The same holds for a job signed under another job name and
 * for a job signed with another secret (web and worker on different secrets).
 *
 * Every reader runs for real here, against one signing module. The per-reader
 * tests use a `__sig` that fails the format check; these signatures have the
 * right format, so only the bound HMAC refuses them.
 */

const SECRET = "test-queue-signing-secret-with-enough-length";

const env = vi.hoisted(() => ({
  QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  QUEUE_SIGNING_ENFORCE: true,
}));
vi.mock("@/lib/env", () => ({ validateEnv: () => env }));

const logWarn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({
  log: { warn: logWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const runUpdateMany = vi.hoisted(() => vi.fn());
const projectUpdateMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: { updateMany: (...a: unknown[]) => runUpdateMany(...a) },
    project: { updateMany: (...a: unknown[]) => projectUpdateMany(...a) },
  },
}));

type QueuedJob = {
  id: string;
  name: string;
  queueName: string;
  data: Record<string, unknown>;
  attemptsMade: number;
  opts: { attempts: number };
  remove: ReturnType<typeof vi.fn>;
};

// BullMQ returns the jobs of the states the caller asks for; every job here is
// queued, so each queue returns its whole list.
function fakeQueue() {
  const jobs: QueuedJob[] = [];
  return { jobs, getJobs: vi.fn(async () => [...jobs]) };
}
const queues = vi.hoisted(() => ({}) as Record<string, ReturnType<typeof fakeQueue>>);
vi.mock("@/lib/queue/audit-queue", () => ({ getAuditQueue: () => queues["audit-runs"] }));
vi.mock("@/lib/queue/repo-clone-queue", () => ({ getRepoCloneQueue: () => queues["repo-clone"] }));
vi.mock("@/lib/queue/graph-index-queue", () => ({ getGraphIndexQueue: () => queues["graph-index"] }));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => queues["prompt-generation"],
}));

import { handleDeadLetteredJob } from "@/lib/queue/dead-letter";
import { leaveIndexingAtRest } from "@/lib/queue/project-at-rest";
import { hasPendingJobForRun, removeQueuedJobsForRun } from "@/lib/queue/run-jobs";
import { readSignedJobData, signJobData } from "@/lib/queue/signing";

// The format before the queue and the job name were bound: an HMAC over the
// canonical JSON of the data alone (flat data, so sorted keys suffice).
function oldSignature(data: Record<string, unknown>): string {
  const sorted = Object.fromEntries(Object.keys(data).sort().map((key) => [key, data[key]]));
  return createHmac("sha256", SECRET).update(JSON.stringify(sorted)).digest("hex");
}

function queued(queueName: string, name: string, data: Record<string, unknown>): QueuedJob {
  return {
    id: `${queueName}-job`,
    name,
    queueName,
    data,
    attemptsMade: 1,
    opts: { attempts: 1 },
    remove: vi.fn(async () => undefined),
  };
}

// Three ways a job reaches a reader without a signature the reader accepts.
// A copy from another queue is in signed-job-roundtrip.test.ts.
const untrusted = {
  "signed by the old version": (queueName: string, name: string, data: Record<string, unknown>) =>
    queued(queueName, name, { ...data, __sig: oldSignature(data) }),
  "signed under another job name": (queueName: string, name: string, data: Record<string, unknown>) =>
    queued(queueName, name, signJobData(queueName, `${name}-other`, data)),
  "signed with another secret": (queueName: string, name: string, data: Record<string, unknown>) => {
    env.QUEUE_SIGNING_SECRET = "a-different-signing-secret-of-enough-length";
    const job = queued(queueName, name, signJobData(queueName, name, data));
    env.QUEUE_SIGNING_SECRET = SECRET;
    return job;
  },
};
const KINDS = Object.keys(untrusted) as (keyof typeof untrusted)[];

const AUDIT_DATA = { auditRunId: "run-1", requestId: "req-1" };
const INDEX_DATA = { projectId: "p1", auditRunId: "run-1", triggeredBy: "post-clone" };

const project = { id: "p1", repoStatus: "INDEXING" };

beforeEach(() => {
  vi.clearAllMocks();
  env.QUEUE_SIGNING_SECRET = SECRET;
  env.QUEUE_SIGNING_ENFORCE = true;
  for (const name of ["audit-runs", "repo-clone", "graph-index", "prompt-generation"]) {
    queues[name] = fakeQueue();
  }
  project.repoStatus = "INDEXING";
  projectUpdateMany.mockImplementation(
    async ({ where, data }: { where: { id: string; repoStatus: string }; data: { repoStatus: string } }) => {
      if (where.id !== project.id || where.repoStatus !== project.repoStatus) return { count: 0 };
      project.repoStatus = data.repoStatus;
      return { count: 1 };
    }
  );
  runUpdateMany.mockResolvedValue({ count: 1 });
});

describe.each(KINDS)("a queued job %s, read with enforcement on", (kind) => {
  const auditJob = () => untrusted[kind]("audit-runs", "audit-run-1", AUDIT_DATA);
  const indexJob = () => untrusted[kind]("graph-index", "graph-index", INDEX_DATA);

  it("has a signature of the right format, so only the HMAC refuses it", () => {
    expect(auditJob().data.__sig).toMatch(/^[a-f0-9]{64}$/);
  });

  it("is refused by the worker", () => {
    expect(() => readSignedJobData(auditJob(), "AuditWorker")).toThrow("queue_job_unsigned");
    expect(() => readSignedJobData(indexJob(), "GraphIndexWorker")).toThrow("queue_job_unsigned");
  });

  it("lands in the dead-letter log as not signed and leaves its run alone", async () => {
    await handleDeadLetteredJob({
      job: auditJob() as unknown as Job,
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("queue_job_unsigned"),
    });

    expect(logWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ signatureValid: false, auditRunId: null })
    );
    expect(runUpdateMany).not.toHaveBeenCalled();
  });

  it("does not count as a pending job, so the watchdog recovers the run", async () => {
    queues["audit-runs"].jobs.push(auditJob());
    queues["graph-index"].jobs.push(indexJob());

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(false);
  });

  it("owns no index step: the at-rest step puts the project back to READY", async () => {
    queues["graph-index"].jobs.push(indexJob());

    await leaveIndexingAtRest("p1");

    expect(project.repoStatus).toBe("READY");
  });

  it("is removed by the cancel sweep, which never reads its project", async () => {
    const job = indexJob();
    queues["graph-index"].jobs.push(job);

    await expect(removeQueuedJobsForRun("run-1")).resolves.toBe(1);

    expect(job.remove).toHaveBeenCalled();
    expect(projectUpdateMany).not.toHaveBeenCalled();
    expect(project.repoStatus).toBe("INDEXING");
  });
});

describe("the same job signed by the new version, read with enforcement on", () => {
  const auditJob = () => queued("audit-runs", "audit-run-1", signJobData("audit-runs", "audit-run-1", AUDIT_DATA));
  const indexJob = () => queued("graph-index", "graph-index", signJobData("graph-index", "graph-index", INDEX_DATA));

  it("is read by the worker without its signature", () => {
    expect(readSignedJobData(auditJob(), "AuditWorker")).toEqual(AUDIT_DATA);
  });

  it("marks its run FAILED when it lands in the dead-letter log", async () => {
    await handleDeadLetteredJob({
      job: auditJob() as unknown as Job,
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("boom"),
    });

    expect(logWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ signatureValid: true, auditRunId: "run-1" })
    );
    expect(runUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "run-1" }) })
    );
  });

  it("counts as a pending job, so the watchdog leaves the run on its queue", async () => {
    queues["audit-runs"].jobs.push(auditJob());

    await expect(hasPendingJobForRun("run-1")).resolves.toBe(true);
  });

  it("owns its index step: the at-rest step keeps the project INDEXING", async () => {
    queues["graph-index"].jobs.push(indexJob());

    await leaveIndexingAtRest("p1");

    expect(project.repoStatus).toBe("INDEXING");
  });
});

describe("a queued job signed by the old version, read with enforcement off", () => {
  // Production refuses QUEUE_SIGNING_ENFORCE=false. This is what it would let
  // through: every reader trusts the old job.
  const auditJob = () => untrusted["signed by the old version"]("audit-runs", "audit-run-1", AUDIT_DATA);

  beforeEach(() => {
    env.QUEUE_SIGNING_ENFORCE = false;
  });

  it("is read by the worker with a warning", () => {
    expect(readSignedJobData(auditJob(), "AuditWorker")).toEqual(AUDIT_DATA);
    expect(logWarn).toHaveBeenCalledWith("queue_job_unsigned", expect.objectContaining({ worker: "AuditWorker" }));
  });

  it("marks its run FAILED when it lands in the dead-letter log", async () => {
    await handleDeadLetteredJob({
      job: auditJob() as unknown as Job,
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("boom"),
    });

    expect(logWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ signatureValid: false, auditRunId: "run-1" })
    );
    expect(runUpdateMany).toHaveBeenCalled();
  });
});
