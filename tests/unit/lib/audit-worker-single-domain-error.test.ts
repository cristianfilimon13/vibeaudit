import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as projectLock from "@/lib/queue/project-lock";
import { prisma } from "@/lib/prisma";
import { AnswerIntegrityError, type IntegrityReason } from "@/lib/audit/answer-integrity";
import { releaseAuditOneLock } from "@/lib/audit/audit-one-lock";
import type { AuditJobData } from "@/lib/queue/audit-queue";
import { startAuditWorker, stopAuditWorker } from "@/lib/queue/audit-worker";
import { RemoteBranchNotFoundError } from "@/lib/github/errors";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";
import { signJobData } from "@/lib/queue/signing";

// A failed single-domain re-audit reports its error to the
// user through the audit-one lock (the toast). A working-copy failure must
// reach it as the fixed public message, never with the server's paths.

const logMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

const auditRunFindUnique = vi.hoisted(() => vi.fn());
const refinementUpsert = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({ log: logMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...a: unknown[]) => auditRunFindUnique(...a),
    },
    auditRefinementRun: {
      upsert: (...a: unknown[]) => refinementUpsert(...a),
    },
  },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    QUEUE_SIGNING_ENFORCE: false,
    QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
    AUDIT_ONE_LOCK_TTL_MS: 60_000,
  }),
}));

const mockRefineAuditRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...a: unknown[]) => mockRefineAuditRun(...a),
}));

const mockRunAudit = vi.hoisted(() => vi.fn());
const mockRunSingleDomain = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/runner", () => ({
  runAudit: (...a: unknown[]) => mockRunAudit(...a),
  runSingleDomain: (...a: unknown[]) => mockRunSingleDomain(...a),
}));

const mockMarkAuditOneLockFailed = vi.hoisted(() => vi.fn());
const mockSetAuditOneLockPhase = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/audit-one-lock", () => ({
  markAuditOneLockFailed: (...a: unknown[]) => mockMarkAuditOneLockFailed(...a),
  setAuditOneLockPhase: (...a: unknown[]) => mockSetAuditOneLockPhase(...a),
  releaseAuditOneLock: vi.fn().mockResolvedValue(undefined),
  renewAuditOneLock: vi.fn().mockResolvedValue(undefined),
}));

const mockReconcileCrossRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/lineage/reconcile", () => ({
  reconcileCrossRun: (...a: unknown[]) => mockReconcileCrossRun(...a),
}));

// transitionRun returns true so the worker proceeds to COMPLETED after refinement.
const mockTransitionRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/run-transitions", () => ({
  transitionRun: (...a: unknown[]) => mockTransitionRun(...a),
}));

// Run the heartbeat-wrapped fn directly without timers.
vi.mock("@/lib/audit/run-heartbeat", () => ({
  withAuditRunHeartbeat: (_id: string, fn: () => Promise<unknown>) => fn(),
}));

const mockAcquireRunLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/run-lock", () => ({
  acquireRunLock: (...a: unknown[]) => mockAcquireRunLock(...a),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(() => ({})),
}));

vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: vi.fn().mockResolvedValue({ skipped: false }),
  sendRunFailedEmail: vi.fn().mockResolvedValue({ skipped: false }),
}));

const workerState = vi.hoisted(() => ({
  processor: null as ((job: unknown) => Promise<void>) | null,
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: (job: unknown) => Promise<void>,
  ) {
    workerState.processor = processor;
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
  Job: class Job {},
  DelayedError: class DelayedError extends Error {},
}));

async function processJob(data: AuditJobData, moveToDelayed = vi.fn()) {
  startAuditWorker();
  if (!workerState.processor) throw new Error("processor not captured");
  await workerState.processor({
    id: "job-1",
    moveToDelayed,
    name: "audit-run",
    queueName: "audit-runs",
    data: signJobData("audit-runs", "audit-run", data),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  auditRunFindUnique.mockResolvedValue({ projectId: "project-1" });
  mockMarkAuditOneLockFailed.mockResolvedValue(undefined);
  mockSetAuditOneLockPhase.mockResolvedValue(undefined);
  mockRunSingleDomain.mockResolvedValue(undefined);
  mockTransitionRun.mockResolvedValue(true);
});

afterEach(stopAuditWorker);

const singleDomainJob = {
  auditRunId: "run-1",
  singleDomain: "SECURITY",
  auditOneLockToken: "lock-token",
  auditOneUserId: "user-1",
} as unknown as AuditJobData;

describe("audit worker — single-domain failure message", () => {
  it("forwards the payer selected at launch to the domain runner", async () => {
    await processJob({ ...singleDomainJob, engine: "claude_api", keySource: "byok" });
    expect(mockRunSingleDomain.mock.calls[0][2]).toMatchObject({
      engine: "claude_api", keySource: "byok",
    });
  });

  it.each(["reject", "resolve"])("keeps the same reservation on backend loss before %s", async (outcome) => {
    const controller = new AbortController();
    const lock = vi.spyOn(projectLock, "acquireProjectLock").mockResolvedValueOnce({
      held: true, db: prisma, signal: controller.signal, release: vi.fn(),
    });
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    mockRunSingleDomain.mockImplementationOnce(async () => {
      controller.abort(new Error("backend lost"));
      if (outcome === "reject") throw controller.signal.reason;
    });

    try {
      await expect(processJob(singleDomainJob, moveToDelayed)).rejects.toThrow();
      expect(moveToDelayed).toHaveBeenCalledOnce();
      expect(mockMarkAuditOneLockFailed).not.toHaveBeenCalled();
      expect(releaseAuditOneLock).not.toHaveBeenCalled();
    } finally {
      lock.mockRestore();
    }
  });

  it("a working-copy failure reaches the user as the fixed public message", async () => {
    const error = new FsWorkingCopyError(
      "source_unreadable",
      "cannot read the source directory /srv/projects/acme"
    );
    mockRunSingleDomain.mockRejectedValue(error);

    await expect(processJob(singleDomainJob)).rejects.toThrow(FsWorkingCopyError);

    expect(mockMarkAuditOneLockFailed).toHaveBeenCalledWith(
      "project-1",
      "lock-token",
      expect.objectContaining({ error: error.publicMessage })
    );
    const [, , details] = mockMarkAuditOneLockFailed.mock.calls[0];
    expect(details.error).not.toContain("/srv/projects/acme");
  });

  it.each<[IntegrityReason, string]>([
    ["answer_interrupted", "The engine stopped before it finished the report. Nothing from this answer was saved."],
    ["answer_refused", "The engine declined to write the report. Nothing from this answer was saved."],
    ["no_report", "The engine returned no audit report. Nothing from this answer was saved."],
    ["end_not_proven", "The answer does not show that the report is complete. Nothing from this answer was saved."],
    ["findings_lost", "The report holds findings that the import could not read. Nothing from this answer was saved."],
  ])("a rejected answer (%s) reaches the user as its fixed public text", async (reason, text) => {
    const error = new AnswerIntegrityError(reason, { state: "unknown" }, null);
    mockRunSingleDomain.mockRejectedValue(error);

    await expect(processJob(singleDomainJob)).rejects.toBe(error);

    expect(mockMarkAuditOneLockFailed).toHaveBeenCalledExactlyOnceWith("project-1", "lock-token", {
      domain: "SECURITY",
      userId: "user-1",
      runId: "run-1",
      error: text,
    });
    expect(releaseAuditOneLock).not.toHaveBeenCalled();
  });

  it("any other failure keeps its message", async () => {
    mockRunSingleDomain.mockRejectedValue(new Error("codex exited with code 1"));

    await expect(processJob(singleDomainJob)).rejects.toThrow("codex exited");

    expect(mockMarkAuditOneLockFailed).toHaveBeenCalledWith(
      "project-1",
      "lock-token",
      expect.objectContaining({ error: "codex exited with code 1" })
    );
  });
});

// The project owner reads the stored text on the run page and in the failed
// email. With open sign-up the owner is not the operator.
describe("audit worker — the stored failure text of a run", () => {
  const raw = "ENOENT: open /srv/repos/project-1/app.ts (key sk-test1234567890abcdefghij)";
  const details = "The details are in the server log (run run-1).";

  // The worker and its cancel watcher read the same run row.
  function serveRun(status: string, previousRunId: string | null = null) {
    auditRunFindUnique.mockResolvedValue({
      status,
      previousRunId,
      projectId: "project-1",
      errorMessage: null,
    });
    mockAcquireRunLock.mockResolvedValue({
      held: true,
      release: vi.fn().mockResolvedValue(undefined),
    });
  }
  const failedWrite = () =>
    mockTransitionRun.mock.calls.find(([, status]) => status === "FAILED")?.[3];

  it("resumes a RUNNING redelivery even when the original job has no continue flag", async () => {
    serveRun("RUNNING");
    mockRunAudit.mockResolvedValueOnce(undefined);
    mockRefineAuditRun.mockResolvedValueOnce({ status: "COMPLETED" });

    await processJob({ auditRunId: "run-1" });

    expect(mockRunAudit).toHaveBeenCalledWith("run-1", {
      continueRun: true, signal: expect.any(AbortSignal),
    });
  });

  it("reads the phase again after acquiring the project and run locks", async () => {
    serveRun("REFINING");
    auditRunFindUnique.mockResolvedValueOnce({ status: "PENDING", projectId: "project-1" });
    mockRefineAuditRun.mockResolvedValueOnce({ status: "COMPLETED" });

    await processJob({ auditRunId: "run-1" });

    expect(mockRunAudit).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).toHaveBeenCalledOnce();
  });

  it.each(["audit", "refinement", "reconcile"])("defers without advancing after %s swallows project lock loss", async (phase) => {
    serveRun(phase === "audit" ? "RUNNING" : phase === "refinement" ? "REFINING" : "RECONCILING");
    const controller = new AbortController();
    const lock = vi.spyOn(projectLock, "acquireProjectLock").mockResolvedValueOnce({
      held: true, db: prisma, signal: controller.signal, release: vi.fn(),
    });
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    const swallow = async () => {
      controller.abort(new Error("backend lost"));
      return { status: "COMPLETED" };
    };
    if (phase === "audit") mockRunAudit.mockImplementationOnce(swallow);
    if (phase === "refinement") mockRefineAuditRun.mockImplementationOnce(swallow);
    if (phase === "reconcile") mockReconcileCrossRun.mockImplementationOnce(swallow);

    try {
      await expect(processJob({ auditRunId: "run-1" }, moveToDelayed)).rejects.toThrow();
      expect(moveToDelayed).toHaveBeenCalledOnce();
      expect(mockTransitionRun).not.toHaveBeenCalled();
    } finally {
      lock.mockRestore();
    }
  });

  it("a failed audit gets the public text, and the log keeps the cause", async () => {
    serveRun("RUNNING");
    mockRunAudit.mockRejectedValue(new Error(raw));

    await expect(processJob({ auditRunId: "run-1" })).rejects.toThrow(raw);

    expect(failedWrite()).toEqual({
      failedPhase: "AUDIT",
      errorMessage: `Audit failed. ${details}`,
      completedAt: expect.any(Date),
    });
    expect(logMock.error).toHaveBeenCalledWith(
      "[AuditWorker] Audit run failed",
      expect.objectContaining({ auditRunId: "run-1", error: raw })
    );
    expect(logMock.error).toHaveBeenCalledWith("failure_text_detail", {
      phase: "audit",
      runId: "run-1",
      projectId: "project-1",
      error: raw,
    });
  });

  it("a failed comparison with the previous run gets the public text", async () => {
    serveRun("RECONCILING", "run-0");
    mockReconcileCrossRun.mockRejectedValue(new Error(raw));

    await expect(processJob({ auditRunId: "run-1" })).rejects.toThrow(raw);

    expect(failedWrite()).toEqual({
      failedPhase: "RECONCILE",
      errorMessage: `Finding match failed. ${details}`,
      completedAt: expect.any(Date),
    });
  });

  it("a failed quality review stores the public text on its own row", async () => {
    serveRun("REFINING");
    mockRefineAuditRun.mockRejectedValue(new Error(raw));
    refinementUpsert.mockResolvedValue({});

    await processJob({ auditRunId: "run-1" });

    const [{ create, update }] = refinementUpsert.mock.calls[0];
    expect(create.errorMessage).toBe(`Quality review failed. ${details}`);
    expect(update.errorMessage).toBe(`Quality review failed. ${details}`);
    expect(logMock.error).toHaveBeenCalledWith(
      "[Refinement] engine failed (pre-pipeline)",
      expect.objectContaining({ auditRunId: "run-1", error: raw })
    );
  });
});

// The domain page shows a failed re-audit only on the run it re-scored.
describe("audit worker — single-domain failure marker", () => {
  it("records the run of the failed re-audit", async () => {
    mockRunSingleDomain.mockRejectedValue(new Error("Autocompact is thrashing"));

    await expect(processJob(singleDomainJob)).rejects.toThrow("Autocompact");

    expect(mockMarkAuditOneLockFailed).toHaveBeenCalledWith("project-1", "lock-token", {
      domain: "SECURITY",
      userId: "user-1",
      runId: "run-1",
      error: "Autocompact is thrashing",
    });
  });
});

// The domain page reads the re-audit's phase from the lock.
describe("audit worker — single-domain phases", () => {
  it("writes each phase to the lock with the job's token", async () => {
    mockRunSingleDomain.mockImplementation(
      async (_projectId: string, _domain: string, options: { onPhase?: (phase: string) => Promise<void> }) => {
        await options.onPhase?.("preparing");
        await options.onPhase?.("auditing");
      }
    );

    await processJob(singleDomainJob);

    expect(mockSetAuditOneLockPhase.mock.calls).toEqual([
      ["project-1", "lock-token", "preparing"],
      ["project-1", "lock-token", "auditing"],
    ]);
  });

  // ioredis queues commands while Redis is down (maxRetriesPerRequest: null),
  // so an awaited phase write would hold the audit until Redis comes back. The
  // phase only feeds the progress display: the audit must not wait for it.
  it("does not wait for the phase write", async () => {
    mockSetAuditOneLockPhase.mockReturnValue(new Promise<void>(() => {}));
    mockRunSingleDomain.mockImplementation(
      async (_projectId: string, _domain: string, options: { onPhase?: (phase: string) => Promise<void> | void }) => {
        await options.onPhase?.("preparing");
        await options.onPhase?.("auditing");
      }
    );

    const outcome = await Promise.race([
      processJob(singleDomainJob).then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 200)),
    ]);

    expect(outcome).toBe("done");
    expect(mockSetAuditOneLockPhase).toHaveBeenCalledTimes(2);
  });

  it("passes no phase callback when the job holds no lock", async () => {
    await processJob({ ...singleDomainJob, auditOneLockToken: undefined } as AuditJobData);

    const [, , options] = mockRunSingleDomain.mock.calls[0];
    expect(options.onPhase).toBeUndefined();
  });
});

// The branch of an older report can be merged and deleted.
describe("audit worker — the branch of the run is gone", () => {
  const branchGone = [
    ["GitHub", () => new RemoteBranchNotFoundError("fix/auth")],
    [
      "filesystem",
      () =>
        new FsWorkingCopyError(
          "branch_not_found",
          'branch "fix/auth" does not exist in /srv/projects/acme'
        ),
    ],
  ] as const;

  it.each(branchGone)("a %s project says which branch is gone and where to audit", async (_source, makeError) => {
    auditRunFindUnique.mockResolvedValue({
      projectId: "project-1",
      branch: "fix/auth",
      project: { branch: "main" },
    });
    mockRunSingleDomain.mockRejectedValue(makeError());

    await expect(processJob(singleDomainJob)).rejects.toThrow();

    const [, , details] = mockMarkAuditOneLockFailed.mock.calls[0];
    expect(details.error).toBe('Branch "fix/auth" no longer exists. Run an audit on "main".');
  });

  it.each(branchGone)("a %s project whose own branch is gone points to the settings", async (_source, makeError) => {
    auditRunFindUnique.mockResolvedValue({
      projectId: "project-1",
      branch: null,
      project: { branch: "fix/auth" },
    });
    mockRunSingleDomain.mockRejectedValue(makeError());

    await expect(processJob(singleDomainJob)).rejects.toThrow();

    const [, , details] = mockMarkAuditOneLockFailed.mock.calls[0];
    expect(details.error).toContain('Branch "fix/auth" no longer exists.');
    expect(details.error).toContain("Project Settings");
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
