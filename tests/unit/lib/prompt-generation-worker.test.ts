import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

vi.mock("@/lib/audit/prompt-generator", () => ({
  generateProjectPrompts: vi.fn(),
}));

type Processor = (job: {
  data: { projectId: string; engine?: string | null; auditRunId?: string };
}) => Promise<void>;

// vi.hoisted so the reference is available inside vi.mock factory (which is hoisted)
const workerState = vi.hoisted(() => ({
  processor: null as Processor | null,
  mockOn: vi.fn(),
  mockClose: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("bullmq", () => ({
  // Use a regular function (not arrow) so `new Worker()` works
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: Processor
  ) {
    workerState.processor = processor;
    this.on = workerState.mockOn;
    this.close = workerState.mockClose;
  }),
}));

const mockProjectFindFirst = vi.fn();
const mockProjectUpdateMany = vi.fn();
const mockAuditRunFindUnique = vi.fn();
const mockAuditRunUpdate = vi.fn();
const mockAuditRunUpdateMany = vi.fn();
const auditQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockSendAutoStartFailedEmail = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction(write: (tx: unknown) => Promise<unknown>) {
      return write(this);
    },
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      updateMany: (...a: unknown[]) => mockProjectUpdateMany(...a),
    },
    auditRun: {
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
    },
  },
}));

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: auditQueueAdd }),
}));

vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: (...args: unknown[]) => mockSendAutoStartFailedEmail(...args),
}));

const mockEnsureSafeClone = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/ensure-safe-clone", () => ({
  ensureSafeClone: (...args: unknown[]) => mockEnsureSafeClone(...args),
  CloneRebuildError: class CloneRebuildError extends Error {},
}));

const mockEnsureCloneOnBranch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/fetch-project", () => ({
  ensureCloneOnBranch: (...args: unknown[]) => mockEnsureCloneOnBranch(...args),
}));

// The test owns the cancel: it aborts this controller where a real watcher
// would see the run go terminal.
const cancellation = vi.hoisted(() => ({
  controller: new AbortController(),
  stop: vi.fn(),
  watch: vi.fn(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: (...args: unknown[]) => cancellation.watch(...args),
}));

import {
  startPromptGenerationWorker,
  stopPromptGenerationWorker,
} from "@/lib/queue/prompt-generation-worker";
import { generateProjectPrompts } from "@/lib/audit/prompt-generator";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { log } from "@/lib/logger";
// A filesystem project's prompts are generated from its working copy.
import { getFsWorkingCopyPath } from "@/lib/repo/fs-working-copy";
import { Worker } from "bullmq";

const mockGenerateProjectPrompts = vi.mocked(generateProjectPrompts);
const mockWorker = vi.mocked(Worker);

const mockProject = {
  id: "proj-1",
  repoType: "filesystem",
  repoPath: "/repo",
  branch: "main",
  autoStartFirstAudit: false,
  userId: "user-1",
  name: "Project",
};
const makeJob = (projectId: string) => ({ data: { projectId } });

const RAW_DETAIL = "ENOENT: open /srv/repos/proj-1/app.ts (key sk-test1234567890abcdefghij)";
const PROJECT_FAILURE_TEXT =
  "Prompt generation failed. The details are in the server log (project proj-1).";

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  workerState.mockClose.mockResolvedValue(undefined);
  mockProjectUpdateMany.mockResolvedValue({ count: 1 });
  mockAuditRunFindUnique.mockReset().mockResolvedValue({ status: "PREPARING_PROMPTS" });
  mockAuditRunUpdate.mockReset().mockResolvedValue({});
  mockAuditRunUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  auditQueueAdd.mockReset().mockResolvedValue(undefined);
  mockSendAutoStartFailedEmail.mockReset();
  mockEnsureCloneOnBranch.mockReset().mockResolvedValue(undefined);
  cancellation.controller = new AbortController();
  cancellation.stop.mockReset();
  cancellation.watch.mockReset().mockImplementation(async () => ({
    signal: cancellation.controller.signal,
    stop: cancellation.stop,
  }));
  startPromptGenerationWorker();
});

afterEach(async () => {
  await stopPromptGenerationWorker();
});

describe("processPromptGenerationJob", () => {
  it("throws when project is not found", async () => {
    mockProjectFindFirst.mockResolvedValue(null);

    await expect(workerState.processor!(makeJob("missing-proj"))).rejects.toThrow(
      "Project missing-proj not found or deleted"
    );

    // No status updates when project doesn't exist
    expect(mockProjectUpdateMany).not.toHaveBeenCalled();
  });

  it("sets status to GENERATING before calling generateProjectPrompts", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });

    await workerState.processor!(makeJob("proj-1"));

    const firstUpdateCall = mockProjectUpdateMany.mock.calls[0][0];
    expect(firstUpdateCall.data.promptGenerationStatus).toBe("GENERATING");
    expect(firstUpdateCall.where).toMatchObject({ deletedAt: null });
  });

  it("bails out cleanly when project is soft-deleted before GENERATING update lands", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockProjectUpdateMany.mockResolvedValueOnce({ count: 0 });

    await workerState.processor!(makeJob("proj-1"));

    expect(mockGenerateProjectPrompts).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it("calls generateProjectPrompts with correct project data", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });

    await workerState.processor!(makeJob("proj-1"));

    expect(mockGenerateProjectPrompts).toHaveBeenCalledWith(
      "proj-1",
      getFsWorkingCopyPath("proj-1"),
      "main",
      expect.any(Function),
      { engine: undefined, signal: expect.any(AbortSignal) }
    );
  });

  describe("the branch of the run", () => {
    const githubProject = {
      ...mockProject,
      repoType: "github_app",
      repoPath: "https://github.com/acme/widgets",
    };
    const runJob = { data: { projectId: "proj-1", auditRunId: "run-1" } };

    beforeEach(() => {
      mockProjectFindFirst.mockResolvedValue(githubProject);
      mockGenerateProjectPrompts.mockResolvedValue({ succeeded: 13, failed: 0, errors: {} });
    });

    const generatedBranch = () => mockGenerateProjectPrompts.mock.calls[0]?.[2];

    it("is the one the prompts describe, with the clone on it first", async () => {
      mockAuditRunFindUnique.mockResolvedValue({ status: "PREPARING_PROMPTS", branch: "fix/auth" });

      await workerState.processor!(runJob);

      expect(mockEnsureCloneOnBranch).toHaveBeenCalledExactlyOnceWith(
        githubProject,
        "fix/auth",
        { auditRunId: "run-1" },
        expect.any(AbortSignal)
      );
      expect(generatedBranch()).toBe("fix/auth");
      expect(mockEnsureCloneOnBranch.mock.invocationCallOrder[0]).toBeLessThan(
        mockGenerateProjectPrompts.mock.invocationCallOrder[0]
      );
    });

    it("is the main branch when the run has none", async () => {
      mockAuditRunFindUnique.mockResolvedValue({ status: "PREPARING_PROMPTS", branch: null });

      await workerState.processor!(runJob);

      expect(generatedBranch()).toBe("main");
    });

    it("fails the run when the clone cannot move to it", async () => {
      mockAuditRunFindUnique.mockResolvedValue({ status: "PREPARING_PROMPTS", branch: "fix/auth" });
      mockEnsureCloneOnBranch.mockRejectedValue(new Error("remote ref not found"));

      await expect(workerState.processor!(runJob)).rejects.toThrow("remote ref not found");

      expect(mockGenerateProjectPrompts).not.toHaveBeenCalled();
      expect(auditQueueAdd).not.toHaveBeenCalled();
    });

    it("a job with no run reads the clone on the branch it has, once it is safe", async () => {
      await workerState.processor!(makeJob("proj-1"));

      expect(mockEnsureCloneOnBranch).not.toHaveBeenCalled();
      expect(mockEnsureSafeClone).toHaveBeenCalledExactlyOnceWith(githubProject, expect.any(AbortSignal));
      expect(mockEnsureSafeClone.mock.invocationCallOrder[0]).toBeLessThan(
        mockGenerateProjectPrompts.mock.invocationCallOrder[0]
      );
      expect(generatedBranch()).toBe("main");
    });
  });

  it("passes selected engine through to generateProjectPrompts", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });

    await workerState.processor!({
      data: { projectId: "proj-1", engine: "codex_cli" },
    });

    expect(mockGenerateProjectPrompts).toHaveBeenCalledWith(
      "proj-1",
      getFsWorkingCopyPath("proj-1"),
      "main",
      expect.any(Function),
      { engine: "codex_cli", signal: expect.any(AbortSignal) }
    );
  });

  it("with a run, the engine, the model and the key source come from the run, not from the job", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockAuditRunFindUnique.mockResolvedValue({
      status: "PREPARING_PROMPTS",
      branch: null,
      engine: "openrouter",
      engineModel: "x-ai/grok-4.6",
      keySource: "managed",
    });
    mockGenerateProjectPrompts.mockResolvedValue({ succeeded: 13, failed: 0, errors: {} });

    await workerState.processor!({
      data: { projectId: "proj-1", engine: "claude_api", auditRunId: "run-or" },
    });

    expect(mockAuditRunFindUnique).toHaveBeenCalledWith({
      where: { id: "run-or" },
      select: expect.objectContaining({ engine: true, engineModel: true, keySource: true }),
    });
    expect(mockGenerateProjectPrompts).toHaveBeenCalledWith(
      "proj-1",
      getFsWorkingCopyPath("proj-1"),
      "main",
      expect.any(Function),
      {
        engine: "openrouter",
        engineModel: "x-ai/grok-4.6",
        keySource: "managed",
        signal: expect.any(AbortSignal),
      }
    );
  });

  it("a legacy run with no key source lets the generator derive it from the project", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockAuditRunFindUnique.mockResolvedValue({
      status: "PREPARING_PROMPTS",
      branch: null,
      engine: "claude_api",
      engineModel: null,
      keySource: null,
    });
    mockGenerateProjectPrompts.mockResolvedValue({ succeeded: 13, failed: 0, errors: {} });

    await workerState.processor!({ data: { projectId: "proj-1", auditRunId: "run-legacy" } });

    expect(mockGenerateProjectPrompts.mock.calls[0][4]).toEqual({
      engine: "claude_api",
      engineModel: null,
      keySource: undefined,
      signal: expect.any(AbortSignal),
    });
  });

  it("sets COMPLETED, promptsGeneratedAt and clears error on success", async () => {
    mockProjectFindFirst.mockResolvedValue({
      ...mockProject,
      autoStartFirstAudit: true,
    });
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });

    await workerState.processor!(makeJob("proj-1"));

    const completedCall = mockProjectUpdateMany.mock.calls.find(
      (c) => c[0].data.promptGenerationStatus === "COMPLETED"
    );
    expect(completedCall).toBeDefined();
    expect(completedCall![0].data.promptsGeneratedAt).toBeInstanceOf(Date);
    expect(completedCall![0].data.promptGenerationError).toBeNull();
    expect(completedCall![0].where).toMatchObject({ deletedAt: null });
    // No auditRunId in this legacy job → no audit handoff. The unified
    // flow always supplies an auditRunId.
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it("skips audit handoff when project is deleted between start and completion", async () => {
    mockProjectFindFirst.mockResolvedValue({
      ...mockProject,
      autoStartFirstAudit: true,
    });
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });
    // GENERATING update succeeds, COMPLETED update finds the row deleted.
    mockProjectUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await workerState.processor!(makeJob("proj-1"));

    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it("sets FAILED when all domains fail without throwing from generator", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 0,
      failed: 2,
      errors: {
        SECURITY: "Codex CLI failed",
        PERFORMANCE: "Codex CLI timed out",
      },
    });

    await expect(workerState.processor!(makeJob("proj-1"))).rejects.toThrow(
      "Prompt generation failed for all 2 domains"
    );

    const failedCall = mockProjectUpdateMany.mock.calls.find(
      (c) => c[0].data.promptGenerationStatus === "FAILED"
    );
    expect(failedCall).toBeDefined();
    expect(failedCall![0].data.promptGenerationError).toBe(PROJECT_FAILURE_TEXT);
  });

  it("keeps COMPLETED but records an error summary when some domains fail", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 12,
      failed: 1,
      errors: {
        SECURITY: RAW_DETAIL,
      },
    });

    await workerState.processor!(makeJob("proj-1"));

    const completedCall = mockProjectUpdateMany.mock.calls.find(
      (c) => c[0].data.promptGenerationStatus === "COMPLETED"
    );
    expect(completedCall).toBeDefined();
    const note = completedCall![0].data.promptGenerationError;
    expect(note).toContain("completed with 1 failed domain");
    expect(note).not.toContain("/srv/repos");
    expect(note).not.toContain("sk-test");
    expect(log.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ projectId: "proj-1", error: `SECURITY: ${RAW_DETAIL}` })
    );
  });

  it("sets FAILED with error message when generateProjectPrompts throws", async () => {
    mockProjectFindFirst.mockResolvedValue({
      ...mockProject,
      autoStartFirstAudit: true,
    });
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Claude API timeout"));

    await expect(workerState.processor!(makeJob("proj-1"))).rejects.toThrow(
      "Claude API timeout"
    );

    const failedCall = mockProjectUpdateMany.mock.calls.find(
      (c) => c[0].data.promptGenerationStatus === "FAILED"
    );
    expect(failedCall).toBeDefined();
    expect(failedCall![0].data.promptGenerationError).toBe(PROJECT_FAILURE_TEXT);
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalled();
  });

  it("does not send the email when project was deleted mid-run", async () => {
    mockProjectFindFirst.mockResolvedValue({
      ...mockProject,
      autoStartFirstAudit: true,
    });
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Claude API timeout"));
    mockProjectUpdateMany
      .mockResolvedValueOnce({ count: 1 }) // GENERATING
      .mockResolvedValueOnce({ count: 0 }); // FAILED → no row matched

    await expect(workerState.processor!(makeJob("proj-1"))).rejects.toThrow(
      "Claude API timeout"
    );
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
  });

  it("re-throws the error after setting FAILED (for BullMQ retry logic)", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Network error"));

    await expect(workerState.processor!(makeJob("proj-1"))).rejects.toThrow(
      "Network error"
    );
  });

  it("scopes project lookup to non-deleted projects", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });

    await workerState.processor!(makeJob("proj-1"));

    const findCall = mockProjectFindFirst.mock.calls[0][0];
    expect(findCall.where).toMatchObject({ deletedAt: null });
  });

  it("does not let an email send failure replace the underlying generator error", async () => {
    mockProjectFindFirst.mockResolvedValue({
      ...mockProject,
      autoStartFirstAudit: true,
    });
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Claude API timeout"));
    mockSendAutoStartFailedEmail.mockRejectedValueOnce(new Error("smtp down"));

    await expect(workerState.processor!(makeJob("proj-1"))).rejects.toThrow(
      "Claude API timeout"
    );
  });
});

describe("auditRunId integration", () => {
  it("with auditRunId on success: sets PREPARING_PROMPTS, then PENDING, enqueues audit with auditRunId", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });

    await workerState.processor!({
      data: { projectId: "proj-1", auditRunId: "run-100" },
    });

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-100" }),
        data: expect.objectContaining({ status: "PREPARING_PROMPTS" }),
      })
    );
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-100" }),
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
    expect(auditQueueAdd).toHaveBeenCalledWith(
      "audit-run-100",
      expect.objectContaining({
        auditRunId: "run-100",
        __sig: expect.any(String),
      }),
      { jobId: "run-100" }
    );
  });

  it("heartbeats the run while generating so the watchdog's short PREPARING window doesn't false-fire", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });

    await workerState.processor!({
      data: { projectId: "proj-1", auditRunId: "run-hb" },
    });

    // The heartbeat seed initializes BOTH progress clocks (updatedAt =
    // liveness, lastProgressAt = progress) so a freshly-entered phase never reads
    // as stale before its first tick.
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "run-hb" }),
      data: { updatedAt: expect.any(Date), lastProgressAt: expect.any(Date) },
    });
  });

  it("idempotency guard: skips generation when the run already advanced past PREPARING (no revert)", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockAuditRunFindUnique.mockResolvedValue({ status: "RUNNING" });

    await workerState.processor!({
      data: { projectId: "proj-1", auditRunId: "run-advanced" },
    });

    expect(mockGenerateProjectPrompts).not.toHaveBeenCalled();
    const revertCall = mockAuditRunUpdateMany.mock.calls.find(
      (c) => (c[0] as { data?: { status?: string } })?.data?.status === "PREPARING_PROMPTS"
    );
    expect(revertCall).toBeUndefined();
  });

  it("with auditRunId + generator throws: marks AuditRun FAILED with failedPhase=PROMPTS", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Claude API timeout"));

    await expect(
      workerState.processor!({ data: { projectId: "proj-1", auditRunId: "run-fail" } })
    ).rejects.toThrow("Claude API timeout");

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-fail" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "PROMPTS",
        }),
      })
    );
  });

  // The project owner reads the run page, the project page and the email. With
  // open sign-up the owner is not the operator.
  it("a generation error with a server path and a key: none of them reaches the owner", async () => {
    mockProjectFindFirst.mockResolvedValue({ ...mockProject, autoStartFirstAudit: true });
    mockAuditRunFindUnique.mockResolvedValue({ status: "PREPARING_PROMPTS", triggeredBy: "auto_first_run" });
    mockGenerateProjectPrompts.mockRejectedValue(new Error(RAW_DETAIL));

    await expect(
      workerState.processor!({ data: { projectId: "proj-1", auditRunId: "run-leak" } })
    ).rejects.toThrow(RAW_DETAIL);

    const publicText =
      "Prompt generation failed. The details are in the server log (run run-leak).";
    const runFailure = mockAuditRunUpdateMany.mock.calls
      .map(([arg]) => arg.data)
      .find((data) => data.status === "FAILED");
    const projectFailure = mockProjectUpdateMany.mock.calls
      .map(([arg]) => arg.data)
      .find((data) => data.promptGenerationStatus === "FAILED");
    expect(runFailure.errorMessage).toBe(publicText);
    expect(projectFailure.promptGenerationError).toBe(publicText);
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "prompt_gen_failed", errorMessage: publicText })
    );
    // The operator still finds the cause in the log.
    expect(log.error).toHaveBeenCalledWith(
      "[PromptGenerationWorker] Generation failed",
      expect.objectContaining({ auditRunId: "run-leak", error: RAW_DETAIL })
    );
  });

  it("cancel-race — conditional update returns count=0 on PREPARING_PROMPTS entry, generator NOT called", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockAuditRunUpdateMany.mockResolvedValueOnce({ count: 0 });

    await workerState.processor!({
      data: { projectId: "proj-1", auditRunId: "run-canceled-entry" },
    });

    expect(mockGenerateProjectPrompts).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it.each(["PREPARING_CHECKLIST", "PREPARING_INDEX", "PREPARING_CLONE"])(
    "a delayed job cannot reset completed prompts in %s",
    async (status) => {
      mockProjectFindFirst.mockResolvedValue(mockProject);
      mockAuditRunFindUnique.mockResolvedValue({ status });
      await workerState.processor!({ data: { projectId: "proj-1", auditRunId: "old" } });
      expect(mockProjectUpdateMany).not.toHaveBeenCalled();
      expect(mockGenerateProjectPrompts).not.toHaveBeenCalled();
    }
  );

  it("cancel-race on PREPARING_PROMPTS entry: the project does not stay GENERATING", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockAuditRunUpdateMany.mockResolvedValueOnce({ count: 0 });

    await workerState.processor!({
      data: { projectId: "proj-1", auditRunId: "run-canceled-entry" },
    });

    const statuses = mockProjectUpdateMany.mock.calls.map(
      (c) => (c[0] as { data: { promptGenerationStatus?: string } }).data.promptGenerationStatus
    );
    expect(statuses).toEqual([]);
  });

  it("cancel-race — conditional update returns count=0 on PENDING handoff, audit NOT enqueued", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });
    // The PREPARING_PROMPTS entry and the heartbeat writes apply; the PENDING
    // handoff simulates cancel winning.
    mockAuditRunUpdateMany.mockImplementation(
      async (args: { data?: { status?: string } }) => ({
        count: args.data?.status === "PENDING" ? 0 : 1,
      })
    );

    await workerState.processor!({
      data: { projectId: "proj-1", auditRunId: "run-canceled-handoff" },
    });

    expect(mockGenerateProjectPrompts).toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it("cancel before handoff: skips audit enqueue", async () => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockGenerateProjectPrompts.mockResolvedValue({
      succeeded: 13,
      failed: 0,
      errors: {},
    });
    mockAuditRunFindUnique.mockResolvedValueOnce({ status: "CANCELED" });

    await workerState.processor!({
      data: { projectId: "proj-1", auditRunId: "run-cancel" },
    });

    expect(auditQueueAdd).not.toHaveBeenCalled();
  });
});

describe("a cancel during prompt generation", () => {
  const runJob = { data: { projectId: "proj-1", auditRunId: "run-cancel-gen" } };
  const preparingRun = {
    status: "PREPARING_PROMPTS",
    triggeredBy: "auto_first_run",
    branch: null,
    engine: "claude_cli",
    engineModel: null,
    keySource: null,
  };
  const pendingReset = {
    where: { id: "proj-1", deletedAt: null, promptGenerationStatus: "GENERATING" },
    data: { promptGenerationStatus: "PENDING", promptGenerationError: null },
  };

  const projectStatuses = () =>
    mockProjectUpdateMany.mock.calls.map(
      (c) => (c[0] as { data: { promptGenerationStatus?: string } }).data.promptGenerationStatus
    );
  const runStatuses = () =>
    mockAuditRunUpdateMany.mock.calls.map(
      (c) => (c[0] as { data?: { status?: string } }).data?.status
    );

  beforeEach(() => {
    // An auto-start project: a failure here would send the auto-start email.
    mockProjectFindFirst.mockResolvedValue({ ...mockProject, autoStartFirstAudit: true });
    mockAuditRunFindUnique.mockResolvedValue(preparingRun);
  });

  it("watches the run and hands the watcher's signal to the generation", async () => {
    mockGenerateProjectPrompts.mockResolvedValue({ succeeded: 13, failed: 0, errors: {} });

    await workerState.processor!(runJob);

    expect(cancellation.watch).toHaveBeenCalledExactlyOnceWith("run-cancel-gen");
    const signal = mockGenerateProjectPrompts.mock.calls[0][4]?.signal;
    expect(signal.aborted).toBe(false);
    cancellation.controller.abort();
    expect(signal.aborted).toBe(true);
    expect(auditQueueAdd).toHaveBeenCalled();
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("regression: an abort during generation returns the project to PENDING: no FAILED, no email, no rethrow", async () => {
    mockGenerateProjectPrompts.mockImplementation(async () => {
      cancellation.controller.abort();
      throw new AuditCanceledError();
    });

    await expect(workerState.processor!(runJob)).resolves.toBeUndefined();

    expect(mockProjectUpdateMany).toHaveBeenLastCalledWith(pendingReset);
    expect(projectStatuses()).not.toContain("FAILED");
    expect(runStatuses()).not.toContain("FAILED");
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("regression: any error caught after the abort is the cancel, not a failure", async () => {
    // An API engine rejects with its SDK's own abort error.
    mockGenerateProjectPrompts.mockImplementation(async () => {
      cancellation.controller.abort();
      throw new Error("Request was aborted.");
    });

    await expect(workerState.processor!(runJob)).resolves.toBeUndefined();

    expect(mockProjectUpdateMany).toHaveBeenLastCalledWith(pendingReset);
    expect(projectStatuses()).not.toContain("FAILED");
    expect(runStatuses()).not.toContain("FAILED");
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("regression: a failure on a run that is already terminal returns the project to PENDING, without the email", async () => {
    // The user canceled, but the watcher has not seen it yet.
    mockAuditRunFindUnique
      .mockResolvedValueOnce(preparingRun)
      .mockResolvedValue({ status: "CANCELED" });
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Claude API timeout"));
    mockAuditRunUpdateMany.mockImplementation(
      async (args: { data?: { status?: string } }) => ({
        count: args.data?.status === "FAILED" ? 0 : 1,
      })
    );

    await expect(workerState.processor!(runJob)).resolves.toBeUndefined();

    expect(runStatuses()).toContain("FAILED");
    expect(mockProjectUpdateMany).toHaveBeenLastCalledWith(pendingReset);
    expect(projectStatuses()).not.toContain("FAILED");
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("a real failure on a run still fails it: FAILED, the email and the rethrow", async () => {
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Claude API timeout"));

    await expect(workerState.processor!(runJob)).rejects.toThrow("Claude API timeout");

    expect(runStatuses()).toContain("FAILED");
    expect(mockProjectUpdateMany).toHaveBeenCalledWith({
      where: { id: "proj-1", deletedAt: null },
      data: {
        promptGenerationStatus: "FAILED",
        promptGenerationError:
          "Prompt generation failed. The details are in the server log (run run-cancel-gen).",
      },
    });
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj-1", reason: "prompt_gen_failed" })
    );
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it.each(["auto_first_run", "manual"])("an audit enqueue error on a %s run preserves completed prompts", async (triggeredBy) => {
    mockAuditRunFindUnique.mockResolvedValue({ ...preparingRun, triggeredBy });
    mockGenerateProjectPrompts.mockResolvedValue({ succeeded: 12, failed: 1, errors: { api: RAW_DETAIL } });
    auditQueueAdd.mockRejectedValueOnce(new Error(RAW_DETAIL));

    await expect(workerState.processor!(runJob)).rejects.toThrow(RAW_DETAIL);

    expect(projectStatuses()).toEqual(["GENERATING", "COMPLETED"]);
    expect(mockProjectUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ promptGenerationError: "Prompt generation completed with 1 failed domain." }),
    }));
    const errorMessage = "Audit launch failed. The details are in the server log (run run-cancel-gen).";
    expect(mockAuditRunUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", failedPhase: "AUDIT", errorMessage }),
    }));
    if (triggeredBy === "auto_first_run") {
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "launch_failed", errorMessage })
      );
    } else {
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    }
  });

  it("preserves completed prompts when cancel wins during audit enqueue", async () => {
    mockGenerateProjectPrompts.mockResolvedValue({ succeeded: 13, failed: 0, errors: {} });
    auditQueueAdd.mockImplementationOnce(async () => {
      cancellation.controller.abort();
      throw new Error("redis down");
    });
    await workerState.processor!(runJob);
    expect(projectStatuses()).toEqual(["GENERATING", "COMPLETED"]);
    expect(runStatuses()).not.toContain("FAILED");
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
  });

  it("sends no first-audit email on a manual run when generation itself fails", async () => {
    mockAuditRunFindUnique.mockResolvedValue({ ...preparingRun, triggeredBy: "manual" });
    mockGenerateProjectPrompts.mockRejectedValue(new Error("generator failed"));
    await expect(workerState.processor!(runJob)).rejects.toThrow("generator failed");
    expect(projectStatuses()).toContain("FAILED");
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
  });

  it("a job without a run keeps its failure as today: no watcher, FAILED, the email and the rethrow", async () => {
    mockGenerateProjectPrompts.mockRejectedValue(new Error("Claude API timeout"));

    await expect(workerState.processor!(makeJob("proj-1"))).rejects.toThrow(
      "Claude API timeout"
    );

    expect(cancellation.watch).not.toHaveBeenCalled();
    expect(mockGenerateProjectPrompts.mock.calls[0][4]?.signal).toBeInstanceOf(AbortSignal);
    expect(projectStatuses()).toContain("FAILED");
    expect(projectStatuses()).not.toContain("PENDING");
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalled();
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
  });
});

describe("startPromptGenerationWorker", () => {
  it("returns the same worker instance on repeated calls (singleton)", () => {
    const w1 = startPromptGenerationWorker();
    const w2 = startPromptGenerationWorker();
    expect(w1).toBe(w2);
  });

  it("uses a long lock and disables stalled retries for long prompt jobs", () => {
    startPromptGenerationWorker();

    expect(mockWorker).toHaveBeenCalledWith(
      "prompt-generation",
      expect.any(Function),
      expect.objectContaining({
        concurrency: 1,
        lockDuration: 8 * 60 * 60 * 1000,
        maxStalledCount: 0,
      })
    );
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
