import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditRunStatus } from "@/generated/prisma";
import type { AuditJobData } from "@/lib/queue/audit-queue";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import * as projectLock from "@/lib/queue/project-lock";
import { signJobData } from "@/lib/queue/signing";
import { stopAuditWorker } from "@/lib/queue/audit-worker";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const dbState = vi.hoisted(() => ({
  client: null as unknown,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) {
          throw new Error("Real-DB test client is not set");
        }
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_ONE_LOCK_TTL_MS: 900_000,
    QUEUE_SIGNING_ENFORCE: false,
    QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  }),
}));

vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn(),
}));

vi.mock("@/lib/audit/claude-client", () => ({
  sendPrompt: vi.fn(),
}));

const mockRunAudit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/runner", () => ({
  runAudit: (...args: unknown[]) => mockRunAudit(...args),
  runSingleDomain: vi.fn(),
}));

const mockRefineAuditRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...args: unknown[]) => mockRefineAuditRun(...args),
}));

const mockReconcileCrossRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/lineage/reconcile", () => ({
  reconcileCrossRun: (...args: unknown[]) => mockReconcileCrossRun(...args),
}));

// The job's cancel watcher. The test aborts it the way the poller would once it
// reads CANCELED from the database.
const cancellation = vi.hoisted(() => ({
  controller: new AbortController(),
  stop: vi.fn(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: vi.fn(async () => ({
    signal: cancellation.controller.signal,
    stop: cancellation.stop,
  })),
}));

const mockAcquireRunLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/run-lock", () => ({
  acquireRunLock: (...args: unknown[]) => mockAcquireRunLock(...args),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(() => ({})),
}));

const mockSendRunCompleteEmail = vi.hoisted(() => vi.fn());
const mockSendRunFailedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: (...args: unknown[]) => mockSendRunCompleteEmail(...args),
  sendRunFailedEmail: (...args: unknown[]) => mockSendRunFailedEmail(...args),
}));

type CapturedJob = {
  moveToDelayed?: (timestamp: number, token?: string) => Promise<void>;
  id: string;
  name: string;
  queueName: string;
  data: ReturnType<typeof signJobData<AuditJobData>>;
};

type CapturedProcessor = (job: CapturedJob) => Promise<void>;

const workerState = vi.hoisted(() => ({
  processor: null as CapturedProcessor | null,
  on: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: CapturedProcessor,
  ) {
    workerState.processor = processor;
    this.on = workerState.on;
    this.close = workerState.close;
  }),
  Job: class Job {},
  DelayedError: class extends Error {},
}));

async function seedRun(tx: TxClient, status: AuditRunStatus = "PENDING") {
  const user = await tx.user.create({
    data: { email: `audit-worker-${crypto.randomUUID()}@example.com` },
  });
  const project = await tx.project.create({
    data: {
      userId: user.id,
      name: `Worker ${crypto.randomUUID()}`,
      slug: `worker-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-worker",
    },
  });
  const run = await tx.auditRun.create({
    data: {
      projectId: project.id,
      slug: `run-${crypto.randomUUID()}`,
      status,
    },
  });

  return { user, project, run };
}

async function currentStatus(tx: TxClient, auditRunId: string) {
  return tx.auditRun.findUniqueOrThrow({
    where: { id: auditRunId },
    select: { status: true, failedPhase: true, errorMessage: true },
  });
}

async function processJob(data: AuditJobData, name = "audit-run", moveToDelayed?: CapturedJob["moveToDelayed"]) {
  const { startAuditWorker } = await import("@/lib/queue/audit-worker");
  startAuditWorker();
  if (!workerState.processor) {
    throw new Error("Audit worker processor was not captured");
  }

  await workerState.processor({
    moveToDelayed,
    id: "job-1",
    name,
    queueName: "audit-runs",
    data: signJobData("audit-runs", name, data),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  cancellation.controller = new AbortController();
  mockRunAudit.mockImplementation(async (auditRunId: string) => {
    const tx = dbState.client as TxClient;
    await tx.auditRun.updateMany({
      where: { id: auditRunId, status: "PENDING" },
      data: { status: "RUNNING", startedAt: new Date() },
    });
    await tx.auditRun.updateMany({
      where: { id: auditRunId, status: "RUNNING" },
      data: { status: "PARSING" },
    });
  });
  mockRefineAuditRun.mockResolvedValue({ status: "COMPLETED" });
  mockReconcileCrossRun.mockResolvedValue({
    resolvedCount: 0,
    carriedCount: 0,
    newCount: 0,
  });
  mockAcquireRunLock.mockResolvedValue({
    held: true,
    release: vi.fn().mockResolvedValue(undefined),
  });
  mockSendRunCompleteEmail.mockResolvedValue({ skipped: false });
  mockSendRunFailedEmail.mockResolvedValue({ skipped: false });
});

afterEach(async () => {
  dbState.client = null;
  await stopAuditWorker();
});

describe("audit worker real-DB status transitions", () => {
  it("defers a lost final domain and resumes the unchanged job without a continue flag", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { run } = await seedRun(tx, "RUNNING");
      const controller = new AbortController();
      const lock = vi.spyOn(projectLock, "acquireProjectLock").mockResolvedValueOnce({
        held: true, db: tx, signal: controller.signal, release: vi.fn(),
      });
      const delay = vi.fn();
      const data = { auditRunId: run.id };
      mockRunAudit.mockImplementationOnce(async () => {
        controller.abort(new Error("backend lost during last domain"));
        // The runner absorbs a domain abort, leaving prior graded results live.
      });
      try {
        await expect(processJob(data, "audit-run", delay)).rejects.toThrow();
        expect(delay).toHaveBeenCalledOnce();
        expect(await currentStatus(tx, run.id)).toMatchObject({ status: "RUNNING" });
        expect(mockRefineAuditRun).not.toHaveBeenCalled();
        expect(mockSendRunCompleteEmail).not.toHaveBeenCalled();
        expect(mockSendRunFailedEmail).not.toHaveBeenCalled();

        await processJob(data);

        expect(mockRunAudit.mock.calls[1][1]).toMatchObject({ continueRun: true });
        expect(await currentStatus(tx, run.id)).toMatchObject({ status: "COMPLETED" });
      } finally {
        lock.mockRestore();
      }
    });
  });

  it("defers behind a checkout owner before taking the run lock", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { project, run } = await seedRun(tx);
      const active = await acquireProjectLock(project.id);
      const delay = vi.fn();
      try {
        expect(active.held).toBe(true);
        await expect(processJob({ auditRunId: run.id }, "audit-run", delay)).rejects.toThrow();
        expect(delay).toHaveBeenCalledOnce();
        expect(mockAcquireRunLock).not.toHaveBeenCalled();
        expect(mockRunAudit).not.toHaveBeenCalled();
        expect(await currentStatus(tx, run.id)).toMatchObject({ status: "PENDING" });
      } finally {
        await active.release();
      }
    });
  });

  it("holds the project through the runner and releases it on failure", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { project, run } = await seedRun(tx);
      mockRunAudit.mockImplementationOnce(async () => {
        const contender = await acquireProjectLock(project.id);
        try {
          expect(contender.held).toBe(false);
          throw new Error("runner failure");
        } finally {
          await contender.release();
        }
      });
      await expect(processJob({ auditRunId: run.id })).rejects.toThrow("runner failure");
      const next = await acquireProjectLock(project.id);
      try {
        expect(next.held).toBe(true);
      } finally {
        await next.release();
      }
    });
  });

  it("moves a run through PENDING, RUNNING, PARSING, REFINING, and COMPLETED", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { run } = await seedRun(tx);

      await processJob({ auditRunId: run.id });

      await expect(currentStatus(tx, run.id)).resolves.toMatchObject({
        status: "COMPLETED",
        failedPhase: null,
      });
      const signal = mockRunAudit.mock.calls[0][1].signal;
      expect(signal.aborted).toBe(false);
      cancellation.controller.abort();
      expect(signal.aborted).toBe(true);
      expect(mockRunAudit).toHaveBeenCalledWith(run.id, { continueRun: false, signal });
      expect(mockRefineAuditRun).toHaveBeenCalledWith(run.id, { signal });
      expect(mockSendRunCompleteEmail).toHaveBeenCalledWith(run.id);
    });
  });

  it("marks the run FAILED when the audit engine throws", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { run } = await seedRun(tx);
      mockRunAudit.mockRejectedValueOnce(new Error("engine failed"));

      await expect(processJob({ auditRunId: run.id })).rejects.toThrow("engine failed");

      await expect(currentStatus(tx, run.id)).resolves.toMatchObject({
        status: "FAILED",
        failedPhase: "AUDIT",
        errorMessage: `Audit failed. The details are in the server log (run ${run.id}).`,
      });
      expect(mockSendRunFailedEmail).toHaveBeenCalledWith(run.id);
    });
  });

  // Removed "does not crash on unexpected job name": the worker dispatches on
  // job.data, never reads job.name, so it exercised the same path as the happy case.

  it("skips terminal runs without rewriting their status", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { run } = await seedRun(tx, "COMPLETED");

      await processJob({ auditRunId: run.id });

      await expect(currentStatus(tx, run.id)).resolves.toMatchObject({
        status: "COMPLETED",
      });
      expect(mockRunAudit).not.toHaveBeenCalled();
      expect(mockRefineAuditRun).not.toHaveBeenCalled();
    });
  });

  it("keeps a run canceled during REFINING canceled, with no refinement row and no failure", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { run, user } = await seedRun(tx);
      // The user presses stop while the reviewer call is in flight: the cancel
      // route writes CANCELED with its own fields, the watcher aborts, and the
      // API engine rejects with its own abort error.
      mockRefineAuditRun.mockImplementationOnce(async (auditRunId: string) => {
        await tx.auditRun.updateMany({
          where: { id: auditRunId, status: "REFINING" },
          data: {
            status: "CANCELED",
            canceledAt: new Date(),
            canceledBy: user.id,
            errorMessage: "Canceled by user",
            completedAt: new Date(),
          },
        });
        cancellation.controller.abort();
        throw new Error("Request was aborted.");
      });

      await expect(processJob({ auditRunId: run.id })).resolves.toBeUndefined();

      await expect(
        tx.auditRefinementRun.findUnique({ where: { auditRunId: run.id } }),
      ).resolves.toBeNull();
      await expect(currentStatus(tx, run.id)).resolves.toMatchObject({
        status: "CANCELED",
        failedPhase: null,
        // The worker writes nothing over the cancel route's fields.
        errorMessage: "Canceled by user",
      });
      expect(mockSendRunFailedEmail).not.toHaveBeenCalled();
      expect(mockSendRunCompleteEmail).not.toHaveBeenCalled();
      expect(cancellation.stop).toHaveBeenCalledTimes(1);
    });
  });
});
