import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  QUEUE_SIGNING_ENFORCE: false,
}));

const logWarn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/env", () => ({
  validateEnv: () => env,
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: logWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  readSignedJobData,
  signJobData,
} from "@/lib/queue/signing";

describe("queue signing enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.QUEUE_SIGNING_ENFORCE = false;
  });

  it("accepts unsigned jobs with a warning when enforcement is disabled", () => {
    const data = readSignedJobData(
      { id: "job-1", name: "clone", data: { projectId: "project-1" } },
      "RepoCloneWorker"
    );

    expect(data).toEqual({ projectId: "project-1" });
    expect(logWarn).toHaveBeenCalledWith("queue_job_unsigned", {
      worker: "RepoCloneWorker",
      jobId: "job-1",
      jobName: "clone",
    });
  });

  it("rejects unsigned jobs when enforcement is enabled", () => {
    env.QUEUE_SIGNING_ENFORCE = true;

    expect(() =>
      readSignedJobData(
        { id: "job-2", name: "audit", data: { auditRunId: "run-1" } },
        "AuditWorker"
      )
    ).toThrow("queue_job_unsigned");
  });

  it("rejects a job signed for another queue when enforcement is enabled", () => {
    env.QUEUE_SIGNING_ENFORCE = true;
    const signed = signJobData("repo-clone", "clone", { projectId: "project-1" });

    expect(() =>
      readSignedJobData(
        { id: "job-4", name: "clone", queueName: "graph-index", data: signed },
        "GraphIndexWorker"
      )
    ).toThrow("queue_job_unsigned");
  });

  it("strips __sig before returning data to worker business logic", () => {
    const signed = signJobData("audit-runs", "audit", {
      auditRunId: "run-1",
      continueRun: true,
    });

    const data = readSignedJobData(
      { id: "job-3", name: "audit", queueName: "audit-runs", data: signed },
      "AuditWorker"
    );

    expect(data).toEqual({ auditRunId: "run-1", continueRun: true });
    expect("__sig" in data).toBe(false);
    expect(logWarn).not.toHaveBeenCalled();
  });
});
