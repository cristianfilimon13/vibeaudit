import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  access: vi.fn().mockResolvedValue(undefined),
  lstat: vi.fn().mockResolvedValue({ isDirectory: () => true }),
  opendir: vi.fn().mockResolvedValue([]),
  rm: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("fs/promises", () => ({
  ...fsMocks,
  default: fsMocks,
}));
vi.mock("node:fs/promises", () => import("fs/promises"));

const gitState = vi.hoisted(() => ({
  fetchMock: vi.fn().mockResolvedValue(undefined),
  rawMock: vi.fn().mockResolvedValue(undefined),
  remoteMock: vi.fn().mockResolvedValue(undefined),
  listRemoteMock: vi.fn().mockResolvedValue(""),
  factoryMock: vi.fn(),
}));

vi.mock("@/lib/github/git-process", async (original) => ({
  ...(await original<typeof import("@/lib/github/git-process")>()),
  readGitInGroup: async () => "false\n",
  runGitInGroup: (args: string[]) => {
    if (args[0] === "fetch") return gitState.fetchMock(args.slice(1));
    if (args[0] === "remote") return gitState.remoteMock(args.slice(1));
    return gitState.rawMock(args);
  },
}));

vi.mock("simple-git", () => ({
  simpleGit: (...args: unknown[]) => {
    gitState.factoryMock(...args);
    const git = {
      fetch: gitState.fetchMock,
      raw: gitState.rawMock,
      remote: gitState.remoteMock,
      clone: vi.fn(),
      listRemote: gitState.listRemoteMock,
      env: () => git,
    };
    return git;
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { log } from "@/lib/logger";
import { cloneRepo, fetchLatest, listRemoteBranches } from "@/lib/github/repo-manager";

const originalBaseDir = process.env.CLONE_BASE_DIR;

afterEach(() => {
  if (originalBaseDir === undefined) {
    delete process.env.CLONE_BASE_DIR;
  } else {
    process.env.CLONE_BASE_DIR = originalBaseDir;
  }
});

describe("repo-manager option hardening", () => {
  it("passes -- before the clone repository argument and branch value", async () => {
    process.env.CLONE_BASE_DIR = "/tmp/repos";

    await cloneRepo({
      projectId: "proj-1",
      url: "https://github.com/acme/repo.git",
      branch: "feature/test",
      pat: "ghp_secret",
    });

    expect(gitState.rawMock).toHaveBeenCalledWith([
      "clone",
      "--depth=1",
      "--single-branch",
      "--config",
      "core.symlinks=false",
      "--branch",
      "feature/test",
      "--",
      "https://github.com/acme/repo.git",
      "/tmp/repos/proj-1",
    ]);
  });

  it("passes -- immediately before the fetch branch ref", async () => {
    process.env.CLONE_BASE_DIR = "/tmp/repos";

    await fetchLatest({
      projectId: "proj-1",
      url: "https://github.com/acme/repo.git",
      branch: "feature/test",
      pat: "ghp_secret",
    });

    expect(gitState.fetchMock).toHaveBeenCalledWith([
      "https://github.com/acme/repo.git",
      "--depth=1",
      "--",
      "feature/test",
    ]);
  });
});

// Every process on the host can read the arguments of a git process, so the
// token never reaches simple-git as an argument or as a `-c` config option.
describe("no git argument carries the token", () => {
  const TOKEN = "ghs_ArgvLeakCanary42";
  const REPO_URL = "https://github.com/acme/repo.git";

  beforeEach(() => {
    process.env.CLONE_BASE_DIR = "/tmp/repos";
    gitState.fetchMock.mockClear();
    gitState.rawMock.mockClear();
    gitState.remoteMock.mockClear();
    gitState.listRemoteMock.mockClear().mockResolvedValue("");
    gitState.factoryMock.mockClear();
  });

  function everythingHandedToGit(): string {
    return JSON.stringify([
      gitState.factoryMock.mock.calls,
      gitState.fetchMock.mock.calls,
      gitState.rawMock.mock.calls,
      gitState.remoteMock.mock.calls,
      gitState.listRemoteMock.mock.calls,
    ]);
  }

  it.each([
    [
      "cloneRepo",
      () => cloneRepo({ projectId: "proj-argv", url: REPO_URL, branch: "main", pat: TOKEN }),
    ],
    [
      "fetchLatest",
      () => fetchLatest({ projectId: "proj-argv", url: REPO_URL, branch: "main", pat: TOKEN }),
    ],
    ["listRemoteBranches", () => listRemoteBranches({ url: REPO_URL, pat: TOKEN })],
  ])("%s hands git the plain URL only", async (_name, run) => {
    await run();

    const handed = everythingHandedToGit();
    expect(handed).toContain(REPO_URL);
    expect(handed).not.toContain(TOKEN);
    expect(handed).not.toContain("x-access-token");
  });
});

// A log line names the kind of credential, never a piece of its value.
describe("clone log lines carry the credential prefix only", () => {
  const TOKEN = "ghs_LogLeakCanaryWxyz";
  const LAST4 = TOKEN.slice(-4);

  beforeEach(() => {
    process.env.CLONE_BASE_DIR = "/tmp/repos";
    vi.mocked(log.info).mockClear();
    vi.mocked(log.warn).mockClear();
    vi.mocked(log.error).mockClear();
    gitState.rawMock.mockClear();
  });

  function everyLogMetadata(): string {
    return JSON.stringify([
      vi.mocked(log.info).mock.calls,
      vi.mocked(log.warn).mock.calls,
      vi.mocked(log.error).mock.calls,
    ]);
  }

  it("logs the clone start with the credential prefix and no end of the token", async () => {
    await cloneRepo({
      projectId: "proj-log",
      url: "https://github.com/acme/repo.git",
      branch: "main",
      pat: TOKEN,
    });

    expect(log.info).toHaveBeenCalledWith(
      "[RepoManager] Starting clone",
      expect.objectContaining({ credentialPrefix: "ghs_" })
    );
    expect(everyLogMetadata()).not.toContain(LAST4);
  });

  it("logs a failed clone without the end of the token", async () => {
    gitState.rawMock.mockRejectedValueOnce(new Error(`remote: auth failed for ${TOKEN}`));

    await expect(
      cloneRepo({
        projectId: "proj-log",
        url: "https://github.com/acme/repo.git",
        branch: "main",
        pat: TOKEN,
      })
    ).rejects.toThrow("remote: auth failed for ghs_***");

    expect(everyLogMetadata()).not.toContain(LAST4);
  });
});
