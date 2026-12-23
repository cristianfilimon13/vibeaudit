// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";

import { nestedJson, STACK_BREAKING_DEPTH } from "@tests/helpers/deep-json";

// When a queue job exhausts its BullMQ attempts it is
// dead-lettered — the linked AuditRun is flipped to FAILED (so the watchdog's
// active-status scan excludes it) and the landing is logged. No auto-retry.

const mockUpdateMany = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
const env = vi.hoisted(() => ({
  QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  QUEUE_SIGNING_ENFORCE: false,
}));
vi.mock("@/lib/env", () => ({ validateEnv: () => env }));
vi.mock("@/lib/prisma", () => ({
  prisma: { auditRun: { updateMany: (...a: unknown[]) => mockUpdateMany(...a) } },
}));
vi.mock("@/lib/logger", () => ({
  log: { warn: (...a: unknown[]) => mockWarn(...a), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { isDeadLettered, handleDeadLetteredJob } from "@/lib/queue/dead-letter";
import { signJobData } from "@/lib/queue/signing";

function job(over: Partial<Job> & { data?: unknown }): Job {
  return { id: "j1", attemptsMade: 1, opts: { attempts: 1 }, data: {}, ...over } as unknown as Job;
}

beforeEach(() => {
  vi.clearAllMocks();
  env.QUEUE_SIGNING_ENFORCE = false;
});

describe("isDeadLettered", () => {
  it("is false for no job, false while retries remain, true once exhausted", () => {
    expect(isDeadLettered(undefined)).toBe(false);
    expect(isDeadLettered(job({ attemptsMade: 1, opts: { attempts: 3 } }))).toBe(false);
    expect(isDeadLettered(job({ attemptsMade: 3, opts: { attempts: 3 } }))).toBe(true);
    // attempts defaults to 1 when unset → first failure is terminal.
    expect(isDeadLettered(job({ attemptsMade: 1, opts: {} }))).toBe(true);
  });
});

describe("handleDeadLetteredJob", () => {
  it("flips the linked active run to FAILED with the phase, scoped to ACTIVE statuses", async () => {
    mockUpdateMany.mockResolvedValue({ count: 1 });
    await handleDeadLetteredJob({
      job: job({ data: { auditRunId: "run-1", __sig: "x" } }),
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("boom"),
    });

    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    const arg = mockUpdateMany.mock.calls[0][0];
    expect(arg.where.id).toBe("run-1");
    expect(arg.where.status.in).toContain("RUNNING"); // scoped to active statuses
    expect(arg.data.status).toBe("FAILED");
    expect(arg.data.failedPhase).toBe("AUDIT");
    expect(mockWarn).toHaveBeenCalledWith("dlq_job_landed", expect.objectContaining({ queue: "audit-runs", jobId: "j1" }));
  });

  // The project owner reads this text on the run page and in the failed email.
  it("an error with a server path and a key: the run gets the public text only", async () => {
    mockUpdateMany.mockResolvedValue({ count: 1 });
    const raw = "ENOENT: open /srv/repos/proj-1/app.ts (key sk-test1234567890abcdefghij)";

    await handleDeadLetteredJob({
      job: job({ data: { auditRunId: "run-1", __sig: "x" } }),
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error(raw),
    });

    expect(mockUpdateMany.mock.calls[0][0].data.errorMessage).toBe(
      "Background job failed. The details are in the server log (run run-1)."
    );
    expect(mockWarn).toHaveBeenCalledWith("dlq_job_landed", expect.objectContaining({ error: raw }));
  });

  it("does nothing to the DB while retries remain", async () => {
    await handleDeadLetteredJob({
      job: job({ attemptsMade: 1, opts: { attempts: 3 }, data: { auditRunId: "run-1" } }),
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("transient"),
    });
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it("logs the landing but skips the update when no auditRunId is present", async () => {
    await handleDeadLetteredJob({
      job: job({ data: { __sig: "x" } }),
      queue: "graph-index",
      failedPhase: "INDEX",
      error: new Error("boom"),
    });
    expect(mockWarn).toHaveBeenCalledWith("dlq_job_landed", expect.objectContaining({ auditRunId: null }));
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });
});

// Job data counts only after the signature verifies, or with enforcement off.
// Someone who can write to Redis can read a real run id from the queued jobs; a
// forged job that dead-letters must not fail that run.
describe("handleDeadLetteredJob — signature trust", () => {
  const forged = () =>
    job({
      queueName: "audit-runs",
      name: "audit-run",
      data: { auditRunId: "run-1", __sig: "x" },
    });

  it("enforce on, invalid signature: logs the landing, leaves the run alone", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;

    await handleDeadLetteredJob({
      job: forged(),
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("queue_job_unsigned"),
    });

    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ queue: "audit-runs", signatureValid: false, auditRunId: null })
    );
  });

  it("enforce on, data nested past the depth limit: logs the landing, leaves the run alone", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;

    await handleDeadLetteredJob({
      job: job({
        queueName: "audit-runs",
        name: "audit-run",
        data: { auditRunId: "run-1", n: nestedJson(STACK_BREAKING_DEPTH), __sig: "a".repeat(64) },
      }),
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("queue_job_unsigned"),
    });

    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ queue: "audit-runs", signatureValid: false, auditRunId: null })
    );
  });

  it("enforce on, valid signature: the run becomes FAILED", async () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    mockUpdateMany.mockResolvedValue({ count: 1 });

    await handleDeadLetteredJob({
      job: job({
        queueName: "audit-runs",
        name: "audit-run",
        data: signJobData("audit-runs", "audit-run", { auditRunId: "run-1" }),
      }),
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("boom"),
    });

    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    const arg = mockUpdateMany.mock.calls[0][0];
    expect(arg.where.id).toBe("run-1");
    expect(arg.data.status).toBe("FAILED");
    expect(mockWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ signatureValid: true, auditRunId: "run-1" })
    );
  });

  it("enforce off, invalid signature: the run becomes FAILED, as before", async () => {
    mockUpdateMany.mockResolvedValue({ count: 1 });

    await handleDeadLetteredJob({
      job: forged(),
      queue: "audit-runs",
      failedPhase: "AUDIT",
      error: new Error("boom"),
    });

    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany.mock.calls[0][0].where.id).toBe("run-1");
    expect(mockWarn).toHaveBeenCalledWith(
      "dlq_job_landed",
      expect.objectContaining({ signatureValid: false, auditRunId: "run-1" })
    );
  });
});
