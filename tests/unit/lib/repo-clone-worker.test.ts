import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

// The App path reads the repo size and the repo id in one GitHub call.
const APP_REPO_ID = 555n;
const mockGetRepoSizeKb = vi.hoisted(() => vi.fn());
const mockCheckDiskSpace = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockCheckCloneMarker = vi.hoisted(() => vi.fn());
const mockLocalCloneExists = vi.hoisted(() => vi.fn());
const mockReadLocalHeadSha = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-manager")>()),
  cloneRepo: vi.fn(),
  // Clone-marker helpers. Defaults make the reuse check fall through to a
  // real clone (marker absent / path absent), preserving the existing assertions.
  checkCloneMarker: (...a: unknown[]) => mockCheckCloneMarker(...a),
  setCloneMarker: vi.fn().mockResolvedValue(undefined),
  localCloneExists: (...a: unknown[]) => mockLocalCloneExists(...a),
  readLocalHeadSha: (...a: unknown[]) => mockReadLocalHeadSha(...a),
  resolveLocalPath: vi.fn().mockReturnValue("/repos/p1"),
  // Size + disk guards. Defaults pass (small repo, ample disk).
  getRepoSizeKb: (...a: unknown[]) => mockGetRepoSizeKb(...a),
  checkDiskSpace: (...a: unknown[]) => mockCheckDiskSpace(...a),
  getCloneBaseDir: () => "/repos",
  MAX_CLONE_SIZE_KB: 2 * 1024 * 1024,
}));

// Filesystem projects build their working copy in the CLONE phase.
const mockMaterializeFsWorkingCopy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/fs-working-copy", () => {
  class FsWorkingCopyError extends Error {
    constructor(
      public readonly code: "branch_not_found" | "source_unreadable" | "copy_failed" | "disk_full",
      detail: string
    ) {
      super(`${code}: ${detail}`);
      this.name = "FsWorkingCopyError";
    }

    get publicMessage(): string {
      return `${this.code}: public detail`;
    }
  }
  return {
    materializeFsWorkingCopy: (...args: unknown[]) => mockMaterializeFsWorkingCopy(...args),
    FsWorkingCopyError,
  };
});

// A working copy with no commit (a non-git source) has no graph to index.
const mockReadRepoRootHeadSha = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/git-head", () => ({
  readRepoRootHeadSha: (...args: unknown[]) => mockReadRepoRootHeadSha(...args),
}));

// PAT-path size resolution uses createUserOctokit().repos.get.
const mockReposGet = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { size: 100 } }));
vi.mock("@/lib/github/client", () => ({
  createUserOctokit: () => ({ repos: { get: mockReposGet } }),
}));

const mockGetCredentialForProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/credentials", async () => {
  const { SourceDisconnectedError } = await import("@/lib/github/errors");
  return {
    getCredentialForProject: (...args: unknown[]) =>
      mockGetCredentialForProject(...args),
    SourceDisconnectedError,
  };
});

const envState = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ AUDIT_GRAPH_INDEXING_ENABLED: envState.enabled }),
}));

const graphQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const graphQueueGetJobs = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  // No other index job runs or waits: the cancel paths own the index step.
  getGraphIndexQueue: () => ({ add: graphQueueAdd, getJobs: graphQueueGetJobs }),
}));

const promptQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: promptQueueAdd }),
}));

const auditQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: auditQueueAdd }),
}));

const mockSendAutoStartFailedEmail = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: (...args: unknown[]) => mockSendAutoStartFailedEmail(...args),
}));

// The graph-disabled handoff asks
// projectNeedsPromptGeneration (coverage check) instead of reading
// Project.promptGenerationStatus off a prisma.project.findUnique call.
const mockProjectNeedsPromptGeneration = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: (...args: unknown[]) =>
    mockProjectNeedsPromptGeneration(...args),
}));

type Processor = (job: {
  data: { projectId: string; auditRunId?: string };
}) => Promise<void>;

const workerState = vi.hoisted(() => ({
  processor: null as Processor | null,
  mockOn: vi.fn(),
  mockClose: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("bullmq", () => ({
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
const mockProjectFindUnique = vi.fn();
const mockProjectUpdate = vi.fn();
const mockProjectUpdateMany = vi.fn();
const mockAuditRunFindUnique = vi.fn();
const mockAuditRunUpdate = vi.fn();
const mockAuditRunUpdateMany = vi.fn();
const mockUserFindFirst = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction(write: (tx: unknown) => Promise<unknown>) {
      return write(this);
    },
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
      update: (...a: unknown[]) => mockProjectUpdate(...a),
      updateMany: (...a: unknown[]) => mockProjectUpdateMany(...a),
    },
    auditRun: {
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
    },
    user: {
      findFirst: (...a: unknown[]) => mockUserFindFirst(...a),
    },
  },
}));

import {
  startRepoCloneWorker,
  stopRepoCloneWorker,
} from "@/lib/queue/repo-clone-worker";
import { cloneRepo, DiskSpaceError } from "@/lib/github/repo-manager";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";
import { githubAccessErrorMessage } from "@/lib/github/access-error-copy";
import { MissingPatError } from "@/lib/github/errors";
import { log } from "@/lib/logger";

const mockClone = vi.mocked(cloneRepo);
const mockLogError = vi.mocked(log.error);

const githubProject = {
  id: "proj-gh",
  repoType: "github_pat",
  repoPath: "https://github.com/me/repo.git",
  branch: "main",
  userId: "user-1",
  name: "My Repo",
  autoStartFirstAudit: false,
};

// A GitHub App project stores the id of its repo at create time.
const appProject = {
  ...githubProject,
  repoType: "github_app",
  githubRepoId: APP_REPO_ID,
};

const filesystemProject = {
  id: "proj-fs",
  repoType: "filesystem",
  repoPath: "/srv/code/app",
  branch: "feature",
  userId: "user-1",
  name: "Local App",
  autoStartFirstAudit: false,
  graphSkipped: false,
};

const makeJob = (projectId: string, auditRunId?: string) => ({
  data: { projectId, auditRunId },
});

beforeEach(() => {
  workerState.processor = null;
  workerState.mockOn.mockReset();
  mockProjectFindFirst.mockReset();
  mockProjectFindUnique.mockReset();
  mockProjectUpdate.mockReset().mockResolvedValue({});
  mockProjectUpdateMany.mockReset().mockResolvedValue({ count: 0 });
  mockAuditRunFindUnique.mockReset();
  mockAuditRunUpdate.mockReset().mockResolvedValue({});
  mockAuditRunUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  mockUserFindFirst.mockReset();
  mockClone.mockReset();
  mockCheckCloneMarker.mockReset().mockResolvedValue(false);
  mockLocalCloneExists.mockReset().mockResolvedValue(false);
  mockReadLocalHeadSha.mockReset().mockResolvedValue(null);
  mockMaterializeFsWorkingCopy.mockReset().mockResolvedValue("/repos/fs/proj-fs");
  mockReadRepoRootHeadSha.mockReset().mockResolvedValue("abc123");
  mockGetCredentialForProject.mockReset().mockResolvedValue({
    kind: "pat",
    token: "ghp_decrypted",
  });
  graphQueueAdd.mockClear();
  graphQueueGetJobs.mockReset().mockResolvedValue([]);
  promptQueueAdd.mockClear();
  auditQueueAdd.mockClear();
  mockSendAutoStartFailedEmail.mockClear();
  mockGetRepoSizeKb.mockReset().mockResolvedValue({ sizeKb: 100, id: APP_REPO_ID });
  mockCheckDiskSpace.mockReset().mockResolvedValue(undefined);
  mockReposGet.mockReset().mockResolvedValue({ data: { size: 100 } });
  mockLogError.mockClear();
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
  envState.enabled = false;
});

afterEach(async () => {
  await stopRepoCloneWorker();
});

const projectActivity = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: projectActivity }));

describe("repo-clone-worker", () => {
  it("defers a late manual job before touching a checkout used by an audit", async () => {
    startRepoCloneWorker();
    projectActivity.mockResolvedValueOnce({ kind: "audit-one", auditRunId: "run" });
    const moveToDelayed = vi.fn();
    const job = { ...makeJob("proj-gh"), moveToDelayed };
    await expect(workerState.processor!(job)).rejects.toThrow();
    expect(moveToDelayed).toHaveBeenCalledOnce();
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockClone).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("a terminal run at the initial poll never starts the clone", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockAuditRunFindUnique.mockResolvedValueOnce({ status: "CANCELED" });
    await workerState.processor!(makeJob("proj-gh", "canceled"));
    expect(mockClone).not.toHaveBeenCalled();
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    expect(graphQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });
  it("happy path: clones and sets status READY", async () => {
    startRepoCloneWorker();
    expect(workerState.processor).toBeTruthy();

    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockResolvedValueOnce(undefined);

    await workerState.processor!(makeJob("proj-gh"));

    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "proj-gh", deletedAt: null },
        data: expect.objectContaining({ repoStatus: "CLONING" }),
      })
    );
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "proj-gh", deletedAt: null },
        data: expect.objectContaining({ repoStatus: "READY", repoCloneError: null }),
      })
    );
    expect(mockClone).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-gh",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_decrypted",
      })
    );
  });

  describe("the branch of the run", () => {
    function serveRun(run: { headSha: string | null; branch: string | null }) {
      mockAuditRunFindUnique.mockResolvedValue({ ...run, status: "PREPARING_CLONE" });
    }

    const clonedBranch = () => mockClone.mock.calls[0]?.[0].branch;

    it.each([
      ["github_pat", { kind: "pat", token: "ghp_decrypted" }],
      ["github_app", { kind: "app", token: "app-token", installationId: 123n }],
    ])("clones it for %s", async (repoType, credential) => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({
        ...githubProject,
        repoType,
        githubRepoId: APP_REPO_ID,
      });
      mockGetCredentialForProject.mockResolvedValueOnce(credential);
      serveRun({ headSha: null, branch: "fix/auth" });

      await workerState.processor!(makeJob("proj-gh", "run-1"));

      expect(clonedBranch()).toBe("fix/auth");
    });

    it("builds the filesystem working copy on it", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(filesystemProject);
      serveRun({ headSha: null, branch: "fix/auth" });

      await workerState.processor!(makeJob("proj-fs", "run-1"));

      expect(mockMaterializeFsWorkingCopy).toHaveBeenCalledWith({
        projectId: "proj-fs",
        sourcePath: "/srv/code/app",
        branch: "fix/auth",
      }, { signal: expect.any(AbortSignal) });
    });

    it("is the main branch when the run has none", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      serveRun({ headSha: null, branch: null });

      await workerState.processor!(makeJob("proj-gh", "run-1"));

      expect(clonedBranch()).toBe("main");
    });

    it("a retried run reuses the clone that is at its commit", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      serveRun({ headSha: "sha-auth", branch: "fix/auth" });
      mockLocalCloneExists.mockResolvedValue(true);
      mockCheckCloneMarker.mockResolvedValue(true);
      mockReadLocalHeadSha.mockResolvedValue("sha-auth");

      await workerState.processor!(makeJob("proj-gh", "run-1"));

      expect(mockClone).not.toHaveBeenCalled();
    });

    // The marker stays after a re-audit or a re-check moves the clone.
    it("a retried run clones again when the clone moved to another branch", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      serveRun({ headSha: "sha-auth", branch: "fix/auth" });
      mockLocalCloneExists.mockResolvedValue(true);
      mockCheckCloneMarker.mockResolvedValue(true);
      mockReadLocalHeadSha.mockResolvedValue("sha-main");

      await workerState.processor!(makeJob("proj-gh", "run-1"));

      expect(clonedBranch()).toBe("fix/auth");
    });
  });

  it("clones github_app projects with the installation token", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(appProject);
    mockGetCredentialForProject.mockResolvedValueOnce({
      kind: "app",
      token: "app-token",
      installationId: 123n,
    });
    mockClone.mockResolvedValueOnce(undefined);

    await workerState.processor!(makeJob("proj-gh"));

    expect(mockClone).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-gh",
        pat: "app-token",
      })
    );
  });

  // The watchdog and the auto-start chain re-clone with no user present. The
  // worker checks that the repo at the path is still the repo the project stored.
  describe("the repo id on the App path", () => {
    function serveAppCredential() {
      mockGetCredentialForProject.mockResolvedValueOnce({
        kind: "app",
        token: "app-token",
        installationId: 123n,
      });
    }

    function expectRepoChangedFailure(auditRunId: string) {
      expect(mockClone).not.toHaveBeenCalled();
      expect(mockCheckDiskSpace).not.toHaveBeenCalled();
      expect(mockProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "proj-gh", deletedAt: null },
          data: expect.objectContaining({
            repoStatus: "FAILED",
            repoCloneError: "github_repo_changed",
          }),
        })
      );
      expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: auditRunId }),
          data: expect.objectContaining({ status: "FAILED", failedPhase: "CLONE" }),
        })
      );
      // The stored message names no path and no repo.
      const failedRun = mockAuditRunUpdateMany.mock.calls
        .map(([arg]) => arg.data)
        .find((data) => data.status === "FAILED");
      expect(failedRun.errorMessage).not.toMatch(/me\/repo|github\.com/);
      expect(graphQueueAdd).not.toHaveBeenCalled();
      expect(promptQueueAdd).not.toHaveBeenCalled();
      expect(auditQueueAdd).not.toHaveBeenCalled();
    }

    it("another repo id at the path: run FAILED with github_repo_changed, no clone", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(appProject);
      serveAppCredential();
      mockGetRepoSizeKb.mockResolvedValueOnce({ sizeKb: 100, id: 999n });

      await expect(
        workerState.processor!(makeJob("proj-gh", "run-changed"))
      ).rejects.toMatchObject({ code: "github_repo_changed" });

      expect(mockGetRepoSizeKb).toHaveBeenCalledWith(123n, "me", "repo");
      expectRepoChangedFailure("run-changed");
    });

    it("no stored repo id: run FAILED with github_repo_changed, no clone", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({ ...appProject, githubRepoId: null });
      serveAppCredential();

      await expect(
        workerState.processor!(makeJob("proj-gh", "run-no-id"))
      ).rejects.toMatchObject({ code: "github_repo_changed" });

      expectRepoChangedFailure("run-no-id");
    });

    it("a repo path that is not a GitHub repo: run FAILED with github_repo_changed, no clone", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({
        ...appProject,
        repoPath: "https://example.com/me/repo.git",
      });
      serveAppCredential();

      await expect(
        workerState.processor!(makeJob("proj-gh", "run-bad-path"))
      ).rejects.toMatchObject({ code: "github_repo_changed" });

      expect(mockGetRepoSizeKb).not.toHaveBeenCalled();
      expectRepoChangedFailure("run-bad-path");
    });

    it("the same repo id: the clone runs as before", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(appProject);
      serveAppCredential();

      await workerState.processor!(makeJob("proj-gh", "run-same"));

      expect(mockCheckDiskSpace).toHaveBeenCalledWith(100, "/repos");
      expect(mockClone).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "proj-gh", pat: "app-token" })
      );
      expect(mockProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "proj-gh", deletedAt: null },
          data: expect.objectContaining({ repoStatus: "READY", repoCloneError: null }),
        })
      );
    });

    it("the PAT path reads no repo id", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({ ...githubProject, githubRepoId: null });

      await workerState.processor!(makeJob("proj-gh", "run-pat"));

      expect(mockGetRepoSizeKb).not.toHaveBeenCalled();
      expect(mockClone).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "proj-gh", pat: "ghp_decrypted" })
      );
    });
  });

  it("marks disconnected app projects with a clear clone error", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({
      ...githubProject,
      repoType: "github_app",
    });
    mockGetCredentialForProject.mockResolvedValueOnce({
      kind: "disconnected",
      reason: "installation_suspended",
    });

    await expect(workerState.processor!(makeJob("proj-gh"))).rejects.toThrow(
      /installation is suspended/
    );
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoStatus: "FAILED",
          repoCloneError: "installation_suspended",
        }),
      })
    );
    expect(mockClone).not.toHaveBeenCalled();
  });

  // The run page and the auto-start email show the run's message as is: the
  // access refusals get the copy with the next step, not an internal id.
  describe("the message of a GitHub access refusal", () => {
    function failedRunMessage(): string {
      const failedRun = mockAuditRunUpdateMany.mock.calls
        .map(([arg]) => arg.data)
        .find((data) => data.status === "FAILED");
      return failedRun.errorMessage;
    }

    it.each([
      [
        "the repo at the path changed",
        "github_repo_changed",
        () => {
          mockGetCredentialForProject.mockResolvedValueOnce({
            kind: "app",
            token: "app-token",
            installationId: 123n,
          });
          mockGetRepoSizeKb.mockResolvedValueOnce({ sizeKb: 100, id: 999n });
        },
      ],
      [
        "the installation belongs to another user",
        "installation_not_owned",
        () => {
          mockGetCredentialForProject.mockResolvedValueOnce({
            kind: "disconnected",
            reason: "installation_not_owned",
          });
        },
      ],
      [
        "the installation is suspended",
        "installation_suspended",
        () => {
          mockGetCredentialForProject.mockResolvedValueOnce({
            kind: "disconnected",
            reason: "installation_suspended",
          });
        },
      ],
    ])("%s: the run and the email get the copy of %s", async (_label, code, serve) => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({ ...appProject, autoStartFirstAudit: true });
      mockAuditRunFindUnique.mockResolvedValue({ triggeredBy: "auto_first_run" });
      serve();

      await expect(workerState.processor!(makeJob("proj-gh", "run-refused"))).rejects.toThrow();

      const copy = githubAccessErrorMessage(code);
      expect(copy).not.toBeNull();
      expect(failedRunMessage()).toBe(copy);
      expect(failedRunMessage()).not.toContain("proj-gh");
      expect(mockProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ repoStatus: "FAILED", repoCloneError: code }),
        })
      );
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: copy })
      );
      // The internal detail stays in the log.
      expect(mockLogError).toHaveBeenCalledWith(
        "[RepoCloneWorker] Clone failed",
        expect.objectContaining({ error: expect.stringContaining("proj-gh") })
      );
    });
  });

  it("marks FAILED with clear message when user has no token", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({
      ...githubProject,
      autoStartFirstAudit: true,
    });
    mockGetCredentialForProject.mockRejectedValueOnce(new MissingPatError("proj-gh"));

    await expect(workerState.processor!(makeJob("proj-gh"))).rejects.toThrow(
      /No GitHub personal access token/
    );
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoStatus: "FAILED",
          repoCloneError: expect.stringMatching(/No GitHub personal access token/),
        }),
      })
    );
    expect(mockClone).not.toHaveBeenCalled();
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalled();
  });

  it("marks FAILED on clone failure", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({
      ...githubProject,
      autoStartFirstAudit: true,
    });
    mockClone.mockRejectedValueOnce(new Error("fatal: remote not found"));

    await expect(workerState.processor!(makeJob("proj-gh"))).rejects.toThrow(
      /remote not found/
    );
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoStatus: "FAILED",
          repoCloneError:
            "Repository clone failed. The details are in the server log (project proj-gh).",
        }),
      })
    );
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalled();
  });

  // The project owner reads the run page, the project page and the email. With
  // open sign-up the owner is not the operator.
  it("a clone error with a server path and a key: none of them reaches the owner", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({ ...githubProject, autoStartFirstAudit: true });
    mockAuditRunFindUnique.mockResolvedValue({ triggeredBy: "auto_first_run" });
    const raw =
      "fatal: could not create /srv/repos/proj-gh/.git (key sk-test1234567890abcdefghij)";
    mockClone.mockRejectedValueOnce(new Error(raw));

    await expect(workerState.processor!(makeJob("proj-gh", "run-leak"))).rejects.toThrow(raw);

    const publicText =
      "Repository clone failed. The details are in the server log (run run-leak).";
    const projectFailure = mockProjectUpdate.mock.calls
      .map(([arg]) => arg.data)
      .find((data) => data.repoStatus === "FAILED");
    const runFailure = mockAuditRunUpdateMany.mock.calls
      .map(([arg]) => arg.data)
      .find((data) => data.status === "FAILED");
    expect(projectFailure.repoCloneError).toBe(publicText);
    expect(runFailure.errorMessage).toBe(publicText);
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "clone_failed", errorMessage: publicText })
    );
    // The operator still finds the cause in the log.
    expect(mockLogError).toHaveBeenCalledWith(
      "[RepoCloneWorker] Clone failed",
      expect.objectContaining({ auditRunId: "run-leak", error: raw })
    );
  });

  it("does not send auto-start email when clone fails without auto-start", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockRejectedValueOnce(new Error("fatal: remote not found"));

    await expect(workerState.processor!(makeJob("proj-gh"))).rejects.toThrow(
      /remote not found/
    );
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
  });

  it("does not send a first-audit email for a later manual run on an auto-start project", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({ ...githubProject, autoStartFirstAudit: true });
    mockAuditRunFindUnique.mockResolvedValue({ triggeredBy: "manual" });
    mockClone.mockRejectedValueOnce(new Error("clone failed"));
    await expect(workerState.processor!(makeJob("proj-gh", "run-manual"))).rejects.toThrow("clone failed");
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
  });

  it("a manual re-clone after the first audit is not a legacy auto-start", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({
      ...githubProject, autoStartFirstAudit: true, auditRuns: [{ id: "earlier" }],
    });
    mockClone.mockRejectedValueOnce(new Error("clone failed"));
    await expect(workerState.processor!(makeJob("proj-gh"))).rejects.toThrow("clone failed");
    expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
  });

  describe("filesystem projects (working copy)", () => {
    it("materializes the working copy instead of cloning, then sets READY", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(filesystemProject);

      await workerState.processor!(makeJob("proj-fs"));

      expect(mockMaterializeFsWorkingCopy).toHaveBeenCalledWith({
        projectId: "proj-fs",
        sourcePath: "/srv/code/app",
        branch: "feature",
      }, { signal: expect.any(AbortSignal) });
      expect(mockGetCredentialForProject).not.toHaveBeenCalled();
      expect(mockClone).not.toHaveBeenCalled();
      expect(mockProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "proj-fs", deletedAt: null },
          data: expect.objectContaining({ repoStatus: "CLONING" }),
        })
      );
      expect(mockProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "proj-fs", deletedAt: null },
          data: expect.objectContaining({ repoStatus: "READY", repoCloneError: null }),
        })
      );
    });

    it("graph enabled + auditRunId: PREPARING_CLONE → PREPARING_INDEX and enqueues graph-index", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(filesystemProject);

      await workerState.processor!(makeJob("proj-fs", "run-fs"));

      expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "run-fs" }),
          data: expect.objectContaining({ status: "PREPARING_CLONE" }),
        })
      );
      expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "run-fs" }),
          data: expect.objectContaining({ status: "PREPARING_INDEX" }),
        })
      );
      expect(graphQueueAdd).toHaveBeenCalledWith(
        "graph-index",
        expect.objectContaining({
          projectId: "proj-fs",
          auditRunId: "run-fs",
          triggeredBy: "post-clone",
        })
      );
    });

    // The admin's graph skip, and a non-git source with no commit to index:
    // the project stays READY_NO_GRAPH and the run goes on without a graph.
    it.each([
      ["the admin skipped the graph", { ...filesystemProject, graphSkipped: true }, "abc123"],
      ["the copy has no commit", filesystemProject, null],
    ])(
      "graph enabled, but %s: READY_NO_GRAPH and straight to the audit, no indexing",
      async (_case, project, headSha) => {
        envState.enabled = true;
        startRepoCloneWorker();
        mockProjectFindFirst.mockResolvedValueOnce(project);
        mockReadRepoRootHeadSha.mockResolvedValue(headSha);
        mockProjectNeedsPromptGeneration.mockResolvedValueOnce(false);

        await workerState.processor!(makeJob("proj-fs", "run-fs-nograph"));

        expect(graphQueueAdd).not.toHaveBeenCalled();
        const statuses = mockProjectUpdate.mock.calls.map(([arg]) => arg.data.repoStatus);
        expect(statuses).toEqual(["CLONING", "READY_NO_GRAPH"]);
        expect(mockAuditRunUpdateMany).not.toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: "PREPARING_INDEX" }) })
        );
        expect(auditQueueAdd).toHaveBeenCalledWith(
          "audit-run-fs-nograph",
          expect.objectContaining({ auditRunId: "run-fs-nograph" }),
          { jobId: "run-fs-nograph" }
        );
      }
    );

    it("graph enabled + a copy with a commit: reads the HEAD of the working copy", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(filesystemProject);

      await workerState.processor!(makeJob("proj-fs", "run-fs-head"));

      expect(mockReadRepoRootHeadSha).toHaveBeenCalledWith("/repos/fs/proj-fs", expect.any(AbortSignal));
      expect(graphQueueAdd).toHaveBeenCalledOnce();
    });

    it("full disk: repoCloneError disk_full and the disk_full alert line", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(filesystemProject);
      mockMaterializeFsWorkingCopy.mockRejectedValueOnce(
        new FsWorkingCopyError("disk_full", "needs 10 bytes, has 1")
      );

      await expect(
        workerState.processor!(makeJob("proj-fs", "run-fs-full"))
      ).rejects.toThrow(/disk_full/);

      expect(mockProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "proj-fs", deletedAt: null },
          data: expect.objectContaining({ repoStatus: "FAILED", repoCloneError: "disk_full" }),
        })
      );
      expect(mockLogError).toHaveBeenCalledWith("[RepoClone] disk_full", expect.anything());
    });

    it("graph disabled + auditRunId + prompts covered: jumps straight to audit", async () => {
      envState.enabled = false;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(filesystemProject);
      mockProjectNeedsPromptGeneration.mockResolvedValueOnce(false);

      await workerState.processor!(makeJob("proj-fs", "run-fs2"));

      expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "run-fs2" }),
          data: expect.objectContaining({ status: "PENDING" }),
        })
      );
      expect(auditQueueAdd).toHaveBeenCalledWith(
        "audit-run-fs2",
        expect.objectContaining({ auditRunId: "run-fs2" }),
        { jobId: "run-fs2" }
      );
      expect(graphQueueAdd).not.toHaveBeenCalled();
    });

    it("working copy failure: run FAILED with failedPhase=CLONE, repoCloneError = the error code", async () => {
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(filesystemProject);
      mockMaterializeFsWorkingCopy.mockRejectedValueOnce(
        new FsWorkingCopyError("branch_not_found", 'branch "feature" does not exist')
      );

      await expect(
        workerState.processor!(makeJob("proj-fs", "run-fs-fail"))
      ).rejects.toThrow(/branch_not_found/);

      expect(mockProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "proj-fs", deletedAt: null },
          data: expect.objectContaining({
            repoStatus: "FAILED",
            repoCloneError: "branch_not_found",
          }),
        })
      );
      expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "run-fs-fail" }),
          data: expect.objectContaining({
            status: "FAILED",
            failedPhase: "CLONE",
            errorMessage: "branch_not_found: public detail",
          }),
        })
      );
      expect(graphQueueAdd).not.toHaveBeenCalled();
      expect(auditQueueAdd).not.toHaveBeenCalled();
    });
  });

  it("skips missing project gracefully", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(null);
    await workerState.processor!(makeJob("nope"));
    expect(mockClone).not.toHaveBeenCalled();
  });

  it("with AUDIT_GRAPH_INDEXING_ENABLED: sets INDEXING and enqueues graph-index", async () => {
    envState.enabled = true;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockResolvedValueOnce(undefined);

    await workerState.processor!(makeJob("proj-gh"));

    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ repoStatus: "INDEXING" }),
      })
    );
    expect(graphQueueAdd).toHaveBeenCalledWith(
      "graph-index",
      expect.objectContaining({
        projectId: "proj-gh",
        triggeredBy: "post-clone",
        __sig: expect.any(String),
      })
    );
  });

  it("graph disabled + auditRunId present: hands off to prompt-generation with auditRunId", async () => {
    envState.enabled = false;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({
      ...githubProject,
      autoStartFirstAudit: true,
    });
    mockClone.mockResolvedValueOnce(undefined);
    mockProjectNeedsPromptGeneration.mockResolvedValueOnce(true);

    await workerState.processor!(makeJob("proj-gh", "run-1"));

    expect(graphQueueAdd).not.toHaveBeenCalled();
    expect(promptQueueAdd).toHaveBeenCalledWith(
      "generate-prompts",
      expect.objectContaining({
        projectId: "proj-gh",
        auditRunId: "run-1",
        __sig: expect.any(String),
      })
    );
    expect(auditQueueAdd).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({ status: "PREPARING_PROMPTS" }),
      })
    );
  });

  it("graph disabled + auditRunId present + prompts already COMPLETED: jumps straight to audit", async () => {
    envState.enabled = false;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({
      ...githubProject,
      autoStartFirstAudit: true,
    });
    mockClone.mockResolvedValueOnce(undefined);
    mockProjectNeedsPromptGeneration.mockResolvedValueOnce(false);

    await workerState.processor!(makeJob("proj-gh", "run-2"));

    expect(promptQueueAdd).not.toHaveBeenCalled();
    expect(auditQueueAdd).toHaveBeenCalledWith(
      "audit-run-2",
      expect.objectContaining({
        auditRunId: "run-2",
        __sig: expect.any(String),
      }),
      { jobId: "run-2" }
    );
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-2" }),
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
  });

  it("graph disabled + no auditRunId + autoStartFirstAudit=false: stays at READY, no handoff", async () => {
    envState.enabled = false;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockResolvedValueOnce(undefined);

    await workerState.processor!(makeJob("proj-gh"));

    expect(promptQueueAdd).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
    expect(graphQueueAdd).not.toHaveBeenCalled();
  });

  it("with auditRunId + graph enabled: sets PREPARING_CLONE then PREPARING_INDEX, enqueues graph-index with auditRunId", async () => {
    envState.enabled = true;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockResolvedValueOnce(undefined);

    await workerState.processor!(makeJob("proj-gh", "run-9"));

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-9" }),
        data: expect.objectContaining({ status: "PREPARING_CLONE" }),
      })
    );
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-9" }),
        data: expect.objectContaining({ status: "PREPARING_INDEX" }),
      })
    );
    expect(graphQueueAdd).toHaveBeenCalledWith(
      "graph-index",
      expect.objectContaining({
        projectId: "proj-gh",
        auditRunId: "run-9",
        triggeredBy: "post-clone",
        __sig: expect.any(String),
      })
    );
  });

  it("with auditRunId on clone failure: marks AuditRun FAILED with failedPhase=CLONE", async () => {
    envState.enabled = true;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockRejectedValueOnce(new Error("fatal: remote not found"));

    await expect(
      workerState.processor!(makeJob("proj-gh", "run-fail"))
    ).rejects.toThrow(/remote not found/);

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-fail" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "CLONE",
          errorMessage:
            "Repository clone failed. The details are in the server log (run run-fail).",
        }),
      })
    );
  });

  it("cancel during clone: skips graph-index handoff", async () => {
    envState.enabled = true;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockResolvedValueOnce(undefined);
    // The worker first reads run.headSha for the clone-reuse check, then
    // (after clone) reads run.status for the cancel check. Mock both, in order.
    mockAuditRunFindUnique.mockResolvedValueOnce({ status: "PREPARING_CLONE" });
    mockAuditRunFindUnique.mockResolvedValueOnce({ headSha: null });
    mockAuditRunFindUnique.mockResolvedValueOnce({ status: "CANCELED" });

    await workerState.processor!(makeJob("proj-gh", "run-cancel"));

    expect(graphQueueAdd).not.toHaveBeenCalled();
  });

  it("cancel-race — when conditional update returns count=0 on PREPARING_CLONE, worker exits without cloning or handing off", async () => {
    envState.enabled = true;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    // simulate cancel having already won the race: the entry conditional
    // updateMany finds the run terminal and applies nothing.
    mockAuditRunUpdateMany.mockResolvedValueOnce({ count: 0 });

    await workerState.processor!(makeJob("proj-gh", "run-canceled"));

    // No clone attempt, no project mutation, no graph handoff.
    expect(mockClone).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(graphQueueAdd).not.toHaveBeenCalled();
    expect(promptQueueAdd).not.toHaveBeenCalled();
  });

  it("cancel-race — when conditional update returns count=0 on PREPARING_INDEX (after clone), graph-index is NOT enqueued", async () => {
    envState.enabled = true;
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockResolvedValueOnce(undefined);
    // First updateMany (PREPARING_CLONE) applies; second one (PREPARING_INDEX) finds CANCELED.
    mockAuditRunUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await workerState.processor!(makeJob("proj-gh", "run-canceled-mid"));

    expect(mockClone).toHaveBeenCalled();
    expect(graphQueueAdd).not.toHaveBeenCalled();
  });

  // A worker that stops on a cancel leaves the project at rest, so the next run
  // derives its clone / index phase again instead of reading a stuck status.
  describe("project state after a cancel or a failed handoff", () => {
    // The project row: `update` lands whatever the status, `updateMany` only
    // when its repoStatus filter matches.
    const projectRow = { repoStatus: "READY" };

    beforeEach(() => {
      projectRow.repoStatus = "READY";
      mockProjectUpdate.mockImplementation(
        async ({ data }: { data: { repoStatus?: string } }) => {
          if (data.repoStatus) projectRow.repoStatus = data.repoStatus;
          return {};
        }
      );
      mockProjectUpdateMany.mockImplementation(
        async ({
          where,
          data,
        }: {
          where: { repoStatus: string };
          data: { repoStatus: string };
        }) => {
          if (projectRow.repoStatus !== where.repoStatus) return { count: 0 };
          projectRow.repoStatus = data.repoStatus;
          return { count: 1 };
        }
      );
    });

    it.each([
      { phase: "INDEX", queue: graphQueueAdd, skipped: false, status: "READY" },
      { phase: "PROMPTS", queue: promptQueueAdd, skipped: false, status: "READY" },
      { phase: "AUDIT", queue: auditQueueAdd, skipped: false, status: "READY" },
      { phase: "PROMPTS", queue: promptQueueAdd, skipped: true, status: "READY_NO_GRAPH" },
      { phase: "AUDIT", queue: auditQueueAdd, skipped: true, status: "READY_NO_GRAPH" },
    ])("preserves the clone on a failed $phase handoff (graph skipped $skipped)", async ({ phase, queue, skipped, status }) => {
      envState.enabled = phase === "INDEX" || skipped;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({ ...githubProject, autoStartFirstAudit: true, graphSkipped: skipped });
      mockAuditRunFindUnique.mockResolvedValue({ triggeredBy: "auto_first_run" });
      mockProjectNeedsPromptGeneration.mockResolvedValueOnce(phase === "PROMPTS");
      queue.mockRejectedValueOnce(new Error("redis down /srv/repos"));

      await expect(workerState.processor!(makeJob("proj-gh", "run-1"))).rejects.toThrow("redis down");

      expect(projectRow.repoStatus).toBe(status);
      expect(mockProjectUpdate.mock.calls.map(([arg]) => arg.data.repoCloneError)).toEqual([null, null]);
      const errorMessage = "Audit launch failed. The details are in the server log (run run-1).";
      expect(mockAuditRunUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED", failedPhase: phase, errorMessage }),
      }));
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "launch_failed", errorMessage })
      );
    });

    it("restores READY when Redis cannot accept the index job or list jobs", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      graphQueueAdd.mockRejectedValueOnce(new Error("index queue unavailable"));
      graphQueueGetJobs.mockRejectedValueOnce(new Error("cannot list jobs"));
      await expect(workerState.processor!(makeJob("proj-gh", "run-1"))).rejects.toThrow("index queue unavailable");
      expect(projectRow.repoStatus).toBe("READY");
      expect(mockProjectUpdateMany).toHaveBeenLastCalledWith({
        where: expect.objectContaining({
          id: "proj-gh",
          repoStatus: "INDEXING",
          auditRuns: { none: expect.objectContaining({ status: expect.anything() }) },
          graphIndexRuns: { none: { status: { in: ["PENDING", "INDEXING"] } } },
        }),
        data: { repoStatus: "READY" },
      });
    });

    it("keeps INDEXING when another job already owns the index", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      graphQueueAdd.mockRejectedValueOnce(new Error("index enqueue failed"));
      graphQueueGetJobs.mockResolvedValueOnce([{ id: "manual", data: { projectId: "proj-gh" } }]);
      await expect(workerState.processor!(makeJob("proj-gh", "run-1"))).rejects.toThrow("index enqueue failed");
      expect(projectRow.repoStatus).toBe("INDEXING");
    });

    it("leaves a manual clone retryable when the index handoff fails", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      graphQueueAdd.mockRejectedValueOnce(new Error("graph queue failed"));
      await expect(workerState.processor!(makeJob("proj-gh"))).rejects.toThrow("graph queue failed");
      expect(projectRow.repoStatus).toBe("FAILED");
      expect(mockProjectUpdateMany).toHaveBeenCalledWith({
        where: { id: "proj-gh", deletedAt: null, repoStatus: "INDEXING" },
        data: { repoStatus: "FAILED", graphIndexError: "Graph indexing could not start." },
      });
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    });

    it("a cleanup error neither replaces the enqueue error nor suppresses its email", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({ ...githubProject, autoStartFirstAudit: true });
      mockAuditRunFindUnique.mockResolvedValue({ triggeredBy: "auto_first_run" });
      graphQueueAdd.mockRejectedValueOnce(new Error("index queue unavailable"));
      graphQueueGetJobs.mockRejectedValueOnce(new Error("cannot list jobs"));
      mockProjectUpdateMany.mockRejectedValueOnce(new Error("cannot restore READY"));
      await expect(workerState.processor!(makeJob("proj-gh", "run-1"))).rejects.toThrow("index queue unavailable");
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "launch_failed" })
      );
      expect(mockLogError).toHaveBeenCalledWith(
        "[RepoCloneWorker] failed to release index handoff",
        expect.objectContaining({ projectId: "proj-gh", error: "cannot restore READY" })
      );
    });

    it.each(["clone", "handoff"])("a %s failure that loses the cancel race sends no email", async (step) => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({ ...githubProject, autoStartFirstAudit: true });
      mockAuditRunFindUnique.mockResolvedValue({ triggeredBy: "auto_first_run" });
      mockAuditRunUpdateMany.mockImplementation(async ({ data }) => ({ count: data.status === "FAILED" ? 0 : 1 }));
      if (step === "clone") mockClone.mockRejectedValueOnce(new Error("clone failed"));
      else graphQueueAdd.mockRejectedValueOnce(new Error("redis down"));
      await expect(workerState.processor!(makeJob("proj-gh", "run-canceled"))).resolves.toBeUndefined();
      expect(projectRow.repoStatus).toBe(step === "clone" ? "PENDING" : "READY");
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    });

    it("cancel after the clone moved the project to INDEXING: back to READY", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      mockClone.mockResolvedValueOnce(undefined);
      mockAuditRunFindUnique.mockResolvedValueOnce({ status: "PREPARING_CLONE" });
      mockAuditRunFindUnique.mockResolvedValueOnce({ headSha: null });
      mockAuditRunFindUnique.mockResolvedValueOnce({ status: "CANCELED" });

      await workerState.processor!(makeJob("proj-gh", "run-cancel"));

      expect(graphQueueAdd).not.toHaveBeenCalled();
      expect(mockProjectUpdateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: "proj-gh", repoStatus: "INDEXING" }),
        data: { repoStatus: "READY" },
      });
      expect(projectRow.repoStatus).toBe("READY");
    });

    // The clone worked and the run is canceled. A cleanup that cannot read the
    // index queue does not know who owns the index step, so INDEXING stays: the
    // next launch derives the index phase from it. It is not a failed clone.
    it("a cancel cleanup that cannot read the index queue: no clone failure, INDEXING stays", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce({ ...githubProject, autoStartFirstAudit: true });
      mockClone.mockResolvedValueOnce(undefined);
      mockAuditRunFindUnique.mockResolvedValueOnce({ status: "PREPARING_CLONE" });
      mockAuditRunFindUnique.mockResolvedValueOnce({ headSha: null });
      mockAuditRunFindUnique.mockResolvedValueOnce({ status: "CANCELED" });
      graphQueueGetJobs.mockRejectedValueOnce(new Error("redis down"));

      await expect(
        workerState.processor!(makeJob("proj-gh", "run-cancel"))
      ).resolves.toBeUndefined();

      expect(projectRow.repoStatus).toBe("INDEXING");
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
      expect(mockLogError).toHaveBeenCalledWith(
        "[RepoCloneWorker] cancel cleanup failed",
        expect.objectContaining({ projectId: "proj-gh", error: "redis down" })
      );
    });

    it("cancel wins the PREPARING_INDEX race: INDEXING back to READY", async () => {
      envState.enabled = true;
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      mockClone.mockResolvedValueOnce(undefined);
      mockAuditRunUpdateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      await workerState.processor!(makeJob("proj-gh", "run-canceled-mid"));

      expect(graphQueueAdd).not.toHaveBeenCalled();
      expect(projectRow.repoStatus).toBe("READY");
    });

    // The worker writes READY or INDEXING before its first cancel check, so no
    // cancel return finds the project at CLONING: the clone it ran is done.
    it("cancel after a clone without graph keeps READY, never CLONING", async () => {
      projectRow.repoStatus = "PENDING";
      startRepoCloneWorker();
      mockProjectFindFirst.mockResolvedValueOnce(githubProject);
      mockClone.mockResolvedValueOnce(undefined);
      mockAuditRunFindUnique.mockResolvedValueOnce({ status: "PREPARING_CLONE" });
      mockAuditRunFindUnique.mockResolvedValueOnce({ headSha: null });
      mockAuditRunFindUnique.mockResolvedValueOnce({ status: "CANCELED" });

      await workerState.processor!(makeJob("proj-gh", "run-cancel"));

      expect(promptQueueAdd).not.toHaveBeenCalled();
      expect(auditQueueAdd).not.toHaveBeenCalled();
      const written = mockProjectUpdate.mock.calls.map(
        ([arg]: [{ data: { repoStatus?: string } }]) => arg.data.repoStatus
      );
      expect(written).toEqual(["CLONING", "READY"]);
      expect(projectRow.repoStatus).toBe("READY");
    });
  });

  it("App repo over the 2 GB cap is rejected before cloning", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(appProject);
    mockGetCredentialForProject.mockResolvedValueOnce({
      kind: "app",
      token: "app-token",
      installationId: 123n,
    });
    mockGetRepoSizeKb.mockResolvedValueOnce({
      sizeKb: 2 * 1024 * 1024 + 1, // just over 2 GB
      id: APP_REPO_ID,
    });

    await expect(workerState.processor!(makeJob("proj-gh", "run-big"))).rejects.toThrow(
      /exceeds 2 GB/
    );
    expect(mockClone).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-big" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "CLONE",
          errorMessage: expect.stringContaining("exceeds 2 GB"),
        }),
      })
    );
  });

  it("insufficient disk space fails the run with a disk_full error before cloning", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject); // PAT path
    mockCheckDiskSpace.mockRejectedValueOnce(
      new DiskSpaceError(600 * 1024 * 1024, 100 * 1024 * 1024)
    );

    await expect(
      workerState.processor!(makeJob("proj-gh", "run-disk"))
    ).rejects.toThrow(/disk_full/);

    expect(mockClone).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-disk" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "CLONE",
          errorMessage: expect.stringContaining("disk_full"),
        }),
      })
    );
    // A dedicated observability line distinguishes disk-full from generic
    // clone failures.
    expect(mockLogError).toHaveBeenCalledWith(
      "[RepoClone] disk_full",
      expect.objectContaining({ projectId: "proj-gh", auditRunId: "run-disk" })
    );
  });

  it("a generic clone failure does NOT emit the disk_full line", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce(githubProject);
    mockClone.mockRejectedValueOnce(new Error("fatal: remote not found"));

    await expect(
      workerState.processor!(makeJob("proj-gh", "run-generic"))
    ).rejects.toThrow(/remote not found/);

    expect(mockLogError).not.toHaveBeenCalledWith(
      "[RepoClone] disk_full",
      expect.anything()
    );
  });

  it("clone fail email throw does not shadow the original error", async () => {
    startRepoCloneWorker();
    mockProjectFindFirst.mockResolvedValueOnce({
      ...githubProject,
      autoStartFirstAudit: true,
    });
    mockClone.mockRejectedValueOnce(new Error("fatal: remote not found"));
    mockSendAutoStartFailedEmail.mockRejectedValueOnce(new Error("smtp down"));

    await expect(workerState.processor!(makeJob("proj-gh"))).rejects.toThrow(
      /remote not found/
    );
  });
});
