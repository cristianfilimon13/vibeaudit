import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockGetCredentialForProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: (...a: unknown[]) => mockGetCredentialForProject(...a),
}));

const mockFetchLatest = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/base-dir", () => ({
  getGithubCloneDir: (id: string) => `/repos/${id}`,
}));
vi.mock("@/lib/github/git-process", async (original) => {
  const mod = await original<typeof import("@/lib/github/git-process")>();
  return {
    ...mod,
    runGitInGroup: (args: string[], opts: Parameters<typeof mod.runGitInGroup>[1]) => {
      if (args[0] === "fetch") return mockFetchLatest({
        target: opts.cwd,
        signal: opts.signal,
        header: mod.gitEnvironment(opts.token).GIT_CONFIG_VALUE_0,
        args: args.slice(1),
      });
    },
  };
});

const mockEnsureSafeClone = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/ensure-safe-clone", () => ({
  ensureSafeClone: (...a: unknown[]) => mockEnsureSafeClone(...a),
}));

const mockIsOnOtherBranch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/fs-working-copy", () => ({
  isOnOtherBranch: (...a: unknown[]) => mockIsOnOtherBranch(...a),
}));

import { ensureCloneOnBranch, fetchLatestForProject } from "@/lib/github/fetch-project";

const project = {
  id: "project-1",
  repoType: "github_app",
  repoPath: "https://github.com/acme/app",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetCredentialForProject.mockResolvedValue({
    kind: "app",
    token: "ghs_secret",
    installationId: BigInt(1),
  });
  mockFetchLatest.mockResolvedValue(undefined);
  mockEnsureSafeClone.mockResolvedValue(true);
});

describe("fetchLatestForProject: abort signal", () => {
  it("looks up no credential when the signal is already aborted", async () => {
    const reason = new Error("lock lost");

    await expect(
      fetchLatestForProject(project, "main", {}, AbortSignal.abort(reason))
    ).rejects.toBe(reason);
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("stops waiting for a credential lookup that never answers", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    mockGetCredentialForProject.mockReturnValue(new Promise(() => {}));

    const fetched = expect(
      fetchLatestForProject(project, "main", {}, controller.signal)
    ).rejects.toBe(reason);
    controller.abort(reason);

    await fetched;
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("fetches with the signal when it stays quiet", async () => {
    const { signal } = new AbortController();

    await fetchLatestForProject(project, "main", {}, signal);

    expect(mockFetchLatest).toHaveBeenCalledExactlyOnceWith({
      target: "/repos/project-1",
      args: [project.repoPath, "--depth=1", "--", "main"],
      header: `Authorization: Basic ${Buffer.from("x-access-token:ghs_secret").toString("base64")}`,
      signal: expect.any(AbortSignal),
    });
  });

  it("forwards an abort to the fetch despite its local timeout", async () => {
    const controller = new AbortController();
    const reason = new Error("canceled");
    mockFetchLatest.mockImplementationOnce(({ signal }) => {
      controller.abort(reason);
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(reason);
    });
    await expect(fetchLatestForProject(project, "main", {}, controller.signal)).rejects.toBe(reason);
  });

  it("works without a signal", async () => {
    await fetchLatestForProject(project, "main", {});

    expect(mockFetchLatest).toHaveBeenCalledExactlyOnceWith({
      target: "/repos/project-1",
      args: [project.repoPath, "--depth=1", "--", "main"],
      header: `Authorization: Basic ${Buffer.from("x-access-token:ghs_secret").toString("base64")}`,
      signal: expect.any(AbortSignal),
    });
  });
});

describe("fetchLatestForProject: a clone made by an older release", () => {
  it("is replaced before the fetch, with the signal of the caller", async () => {
    const { signal } = new AbortController();

    await fetchLatestForProject(project, "main", {}, signal);

    expect(mockEnsureSafeClone).toHaveBeenCalledExactlyOnceWith(project, signal);
    expect(mockEnsureSafeClone.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetchLatest.mock.invocationCallOrder[0]
    );
  });

  it("is not fetched when it cannot be replaced", async () => {
    mockEnsureSafeClone.mockRejectedValue(new Error("rebuild failed"));

    await expect(fetchLatestForProject(project, "main", {})).rejects.toThrow("rebuild failed");
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("is not touched for a source the project can no longer read", async () => {
    mockGetCredentialForProject.mockResolvedValue({
      kind: "disconnected",
      reason: "source_disconnected",
    });

    await expect(fetchLatestForProject(project, "main", {})).rejects.toMatchObject({
      reason: "source_disconnected",
    });
    expect(mockEnsureSafeClone).not.toHaveBeenCalled();
  });
});

// A READY GitHub project skips the clone phase, so its clone can still be on the
// branch of an earlier run.
describe("ensureCloneOnBranch", () => {
  it("replaces an old clone on the branch too, with the signal of the caller", async () => {
    mockIsOnOtherBranch.mockResolvedValue(false);
    const { signal } = new AbortController();

    await ensureCloneOnBranch(project, "fix/auth", {}, signal);

    expect(mockEnsureSafeClone).toHaveBeenCalledExactlyOnceWith(project, signal);
    expect(mockEnsureSafeClone.mock.invocationCallOrder[0]).toBeLessThan(
      mockIsOnOtherBranch.mock.invocationCallOrder[0]
    );
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("moves a clone that is on another branch", async () => {
    mockIsOnOtherBranch.mockResolvedValue(true);

    await ensureCloneOnBranch(project, "fix/auth", {});

    expect(mockIsOnOtherBranch).toHaveBeenCalledExactlyOnceWith("/repos/project-1", "fix/auth", undefined);
    expect(mockFetchLatest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ target: "/repos/project-1", args: expect.arrayContaining(["fix/auth"]) })
    );
  });

  it("stops the branch fetch when the prompt job is canceled", async () => {
    mockIsOnOtherBranch.mockResolvedValue(true);
    const controller = new AbortController();
    const reason = new Error("run canceled");
    mockFetchLatest.mockImplementationOnce(async ({ signal }) => {
      controller.abort(reason);
      signal?.throwIfAborted();
    });

    await expect(ensureCloneOnBranch(project, "fix/auth", {}, controller.signal)).rejects.toBe(
      reason
    );
    expect(mockFetchLatest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        args: expect.arrayContaining(["fix/auth"]),
        signal: expect.objectContaining({ aborted: true, reason }),
      })
    );
    expect(mockIsOnOtherBranch).toHaveBeenCalledWith("/repos/project-1", "fix/auth", controller.signal);
  });

  it("leaves a clone that is on the branch alone", async () => {
    mockIsOnOtherBranch.mockResolvedValue(false);

    await ensureCloneOnBranch(project, "fix/auth", {});

    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("never moves the working copy of a filesystem project, but replaces an old one", async () => {
    mockIsOnOtherBranch.mockResolvedValue(true);
    const fsProject = { ...project, repoType: "filesystem" };
    const { signal } = new AbortController();

    await ensureCloneOnBranch(fsProject, "fix/auth", {}, signal);

    // A run that was in its prompt phase during an upgrade has the copy of the
    // older release.
    expect(mockEnsureSafeClone).toHaveBeenCalledExactlyOnceWith(fsProject, signal);
    expect(mockIsOnOtherBranch).not.toHaveBeenCalled();
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("fails when the clone cannot move", async () => {
    mockIsOnOtherBranch.mockResolvedValue(true);
    mockGetCredentialForProject.mockResolvedValue({
      kind: "disconnected",
      reason: "source_disconnected",
    });

    await expect(ensureCloneOnBranch(project, "fix/auth", {})).rejects.toMatchObject({
      reason: "source_disconnected",
    });
  });
});
