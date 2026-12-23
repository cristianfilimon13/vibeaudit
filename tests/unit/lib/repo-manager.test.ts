import { execFileSync } from "node:child_process";
import { promises as realFs } from "node:fs";
import { tmpdir } from "node:os";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resolve, join } from "path";

import { scrubProcessEnv } from "../../scrubbed-env";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Hoisted mocks — referenceable inside vi.mock factories
const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  access: vi.fn(),
  lstat: vi.fn(),
  opendir: vi.fn(),
  readdir: vi.fn().mockResolvedValue([]),
  rm: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("fs/promises", () => ({
  ...fsMocks,
  default: fsMocks,
}));
vi.mock("node:fs/promises", () => import("fs/promises"));

// One record per simple-git instance: the options it was built with, the
// environment handed to `.env()`, and the commands it ran, in order.
interface GitInstance {
  options: {
    baseDir?: string;
    abort?: AbortSignal;
    allowEnvironment?: readonly string[];
    allowConfig?: readonly string[];
    config?: readonly string[];
  };
  env?: Record<string, string | undefined>;
}
interface GitCall {
  method: string;
  args: unknown;
  instance: GitInstance;
}

const gitState = vi.hoisted(() => ({
  cloneMock: vi.fn().mockResolvedValue(undefined),
  fetchMock: vi.fn().mockResolvedValue(undefined),
  rawMock: vi.fn().mockResolvedValue(undefined),
  remoteMock: vi.fn().mockResolvedValue(undefined),
  listRemoteMock: vi.fn(),
  // `git config` reads: the symlink setting of a clone. Kept apart from the
  // commands that change the clone or reach the network.
  configMock: vi.fn(),
  calls: [] as GitCall[],
}));

vi.mock("@/lib/github/git-process", async (original) => {
  const mod = await original<typeof import("@/lib/github/git-process")>();
  return {
    ...mod,
    readGitInGroup: (args: string[]) => gitState.configMock(args),
    runGitInGroup: (args: string[], opts: Parameters<typeof mod.runGitInGroup>[1]) => {
      const instance = {
        options: { baseDir: opts.cwd, abort: opts.signal },
        env: mod.gitEnvironment(opts.token),
      };
      const action = args[0];
      const method = action === "remote" || action === "fetch" ? action : "raw";
      const argv = method === "raw" ? args : args.slice(1);
      gitState.calls.push({ method, args: argv, instance });
      return gitState[`${method}Mock`](argv);
    },
  };
});

vi.mock("simple-git", () => ({
  simpleGit: (cwd?: string | object, opts?: object) => {
    const options = (
      typeof cwd === "object" ? cwd : { ...opts, baseDir: cwd }
    ) as GitInstance["options"];
    const instance: GitInstance = { options };
    const track =
      (method: string, mock: (args: unknown) => unknown) =>
      (args: unknown) => {
        gitState.calls.push({ method, args, instance });
        return mock(args);
      };
    const git = {
      clone: track("clone", gitState.cloneMock),
      fetch: track("fetch", gitState.fetchMock),
      raw: track("raw", gitState.rawMock),
      remote: track("remote", gitState.remoteMock),
      listRemote: track("listRemote", gitState.listRemoteMock),
      env: (value: Record<string, string | undefined>) => {
        instance.env = value;
        return git;
      },
    };
    return git;
  },
}));

import {
  resolveLocalPath,
  getCloneBaseDir,
  cloneRepo,
  fetchLatest,
  listRemoteBranches,
  localCloneExists,
  networkGit,
  removeLocalClone,
} from "@/lib/github/repo-manager";
import { CloneMissingError, RemoteBranchNotFoundError } from "@/lib/github/errors";
import { getGithubCloneDir } from "@/lib/repo/base-dir";

const TOKEN_ENV_NAMES = [
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_KEY_1",
  "GIT_CONFIG_VALUE_1",
  "GIT_TERMINAL_PROMPT",
];

function tokenEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function callOf(method: string): GitCall {
  const call = gitState.calls.find((c) => c.method === method);
  if (!call) throw new Error(`git ${method} was not called`);
  return call;
}

// The token instance is the only one that may pass GIT_* variables to git.
function expectTokenOnlyInEnv(instance: GitInstance, token: string): void {
  expect(instance.env).toMatchObject(tokenEnv(token));
  expect([...(instance.options.allowEnvironment ?? [])].sort()).toEqual(
    [...TOKEN_ENV_NAMES].sort()
  );
  expect(instance.options.allowConfig).toEqual(["credential.helper", "core.symlinks"]);
}

function expectNoGitPermissions(instance: GitInstance): void {
  expect(instance.env).toBeUndefined();
  expect(instance.options.allowEnvironment).toBeUndefined();
  expect(instance.options.allowConfig).toBeUndefined();
}

beforeEach(() => {
  gitState.calls.length = 0;
  fsMocks.lstat.mockReset().mockResolvedValue({ isDirectory: () => true });
  fsMocks.opendir.mockReset().mockResolvedValue([]);
  // A clone made by `cloneRepo` has the setting.
  gitState.configMock.mockReset().mockResolvedValue("false\n");
});

describe("repo-manager — pure helpers", () => {
  const originalBaseDir = process.env.CLONE_BASE_DIR;

  beforeEach(() => {
    delete process.env.CLONE_BASE_DIR;
  });

  afterEach(() => {
    if (originalBaseDir === undefined) {
      delete process.env.CLONE_BASE_DIR;
    } else {
      process.env.CLONE_BASE_DIR = originalBaseDir;
    }
  });

  describe("getCloneBaseDir", () => {
    it("defaults to ./repos when unset", () => {
      expect(getCloneBaseDir()).toBe(resolve("./repos"));
    });

    it("honors CLONE_BASE_DIR env", () => {
      process.env.CLONE_BASE_DIR = "/tmp/audit-repos";
      expect(getCloneBaseDir()).toBe(resolve("/tmp/audit-repos"));
    });
  });

  describe("resolveLocalPath", () => {
    // Filesystem projects read their working copy, never the source.
    it("returns the working copy CLONE_BASE_DIR/fs/<id> for filesystem projects", () => {
      process.env.CLONE_BASE_DIR = "/var/lib/vibeaudit/repos";
      const path = resolveLocalPath({
        id: "abc",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
      });
      expect(path).toBe(join("/var/lib/vibeaudit/repos", "fs", "abc"));
      expect(path).not.toBe("/Users/me/repo");
    });

    it("uses the default base dir for the filesystem working copy when unset", () => {
      const path = resolveLocalPath({
        id: "abc",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
      });
      expect(path).toBe(join(resolve("./repos"), "fs", "abc"));
    });

    it("returns CLONE_BASE_DIR/<id> for github projects", () => {
      process.env.CLONE_BASE_DIR = "/var/lib/vibeaudit/repos";
      const path = resolveLocalPath({
        id: "cmabc",
        repoType: "github_app",
        repoPath: "https://github.com/org/repo.git",
      });
      expect(path).toBe(join("/var/lib/vibeaudit/repos", "cmabc"));
    });

    it("uses default base dir for github projects when unset", () => {
      const path = resolveLocalPath({
        id: "xyz",
        repoType: "github_pat",
        repoPath: "https://github.com/org/repo.git",
      });
      expect(path).toBe(join(resolve("./repos"), "xyz"));
    });
  });
});

describe("repo-manager — cloneRepo", () => {
  beforeEach(() => {
    gitState.rawMock.mockReset().mockResolvedValue(undefined);
    gitState.remoteMock.mockReset().mockResolvedValue(undefined);
    fsMocks.access.mockReset().mockRejectedValue(new Error("ENOENT"));
    fsMocks.rm.mockReset().mockResolvedValue(undefined);
    fsMocks.mkdir.mockReset().mockResolvedValue(undefined);
    process.env.CLONE_BASE_DIR = "/tmp/repos";
  });

  afterEach(() => {
    delete process.env.CLONE_BASE_DIR;
  });

  it("clones the plain URL shallow, with the token only in git's environment", async () => {
    await cloneRepo({
      projectId: "proj-1",
      url: "https://github.com/me/repo.git",
      branch: "main",
      pat: "ghp_secret_token",
    });

    expect(gitState.rawMock).toHaveBeenCalledTimes(1);
    expect(gitState.rawMock).toHaveBeenCalledWith([
      "clone",
      "--depth=1",
      "--single-branch",
      "--config",
      "core.symlinks=false",
      "--branch",
      "main",
      "--",
      "https://github.com/me/repo.git",
      join("/tmp/repos", "proj-1"),
    ]);
    expect(callOf("raw").instance.env).toMatchObject(tokenEnv("ghp_secret_token"));
    // The origin URL is plain from the start: nothing to rewrite after the clone.
    expect(gitState.remoteMock).not.toHaveBeenCalled();
  });

  it("keeps the process environment and drops the git variables simple-git guards", async () => {
    const saved = {
      PATH: process.env.PATH,
      GIT_EDITOR: process.env.GIT_EDITOR,
      PAGER: process.env.PAGER,
    };
    process.env.PATH = "/usr/local/bin:/usr/bin";
    process.env.GIT_EDITOR = "vim";
    process.env.PAGER = "less";
    try {
      await cloneRepo({
        projectId: "proj-env",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_env",
      });
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    const env = callOf("raw").instance.env;
    expect(env?.PATH).toBe("/usr/local/bin:/usr/bin");
    // simple-git rejects a guarded variable handed to `.env()` by name.
    expect(env).not.toHaveProperty("GIT_EDITOR");
    expect(env).not.toHaveProperty("PAGER");
  });

  it("removes existing clone dir before re-cloning", async () => {
    fsMocks.access.mockResolvedValueOnce(undefined); // path exists

    await cloneRepo({
      projectId: "proj-2",
      url: "https://github.com/me/repo.git",
      branch: "develop",
      pat: "ghp_abc",
    });

    expect(fsMocks.rm).toHaveBeenCalledWith(join("/tmp/repos", "proj-2"), {
      recursive: true,
      force: true,
    });
    expect(gitState.rawMock).toHaveBeenCalled();
  });

  it("sanitizes PAT out of error messages when clone fails", async () => {
    gitState.rawMock.mockRejectedValueOnce(
      new Error(
        "fatal: could not authenticate with https://x-access-token:ghp_leak_12345@github.com/me/repo.git"
      )
    );

    let caught: Error | null = null;
    try {
      await cloneRepo({
        projectId: "proj-3",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_leak_12345",
      });
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).not.toContain("ghp_leak_12345");
    expect(caught!.message).toContain("x-access-token:***@");
  });
});

describe("repo-manager — fetchLatest", () => {
  beforeEach(() => {
    gitState.fetchMock.mockReset().mockResolvedValue(undefined);
    gitState.rawMock.mockReset().mockResolvedValue(undefined);
    gitState.remoteMock.mockReset().mockResolvedValue(undefined);
    fsMocks.access.mockReset().mockResolvedValue(undefined); // clone dir exists
    process.env.CLONE_BASE_DIR = "/tmp/repos";
  });

  afterEach(() => {
    delete process.env.CLONE_BASE_DIR;
  });

  it("sets origin to the plain URL, then fetches with the token only in git's environment", async () => {
    await fetchLatest({
      projectId: "proj-fetch",
      url: "https://github.com/me/repo.git",
      branch: "main",
      pat: "ghp_fetch_pat",
    });

    // A clone from before this change may hold the token in its origin URL.
    expect(gitState.calls.map((c) => [c.method, c.args])).toEqual([
      ["remote", ["set-url", "origin", "https://github.com/me/repo.git"]],
      ["fetch", ["https://github.com/me/repo.git", "--depth=1", "--", "main"]],
      ["raw", ["-c", "core.symlinks=false", "checkout", "-B", "main", "FETCH_HEAD"]],
    ]);
    expect(callOf("fetch").instance.env).toMatchObject(tokenEnv("ghp_fetch_pat"));
    for (const field of TOKEN_ENV_NAMES) {
      expect(callOf("remote").instance.env).not.toHaveProperty(field);
      expect(callOf("raw").instance.env).not.toHaveProperty(field);
    }
  });

  it("throws when clone path does not exist", async () => {
    fsMocks.access.mockRejectedValueOnce(new Error("ENOENT"));

    await expect(
      fetchLatest({
        projectId: "never-cloned",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_xxx",
      })
    ).rejects.toThrow(CloneMissingError);
  });

  it("names the branch when the remote no longer has it", async () => {
    gitState.fetchMock.mockRejectedValueOnce(
      new Error("fatal: couldn't find remote ref fix/auth")
    );

    const error = await fetchLatest({
      projectId: "proj-f",
      url: "https://github.com/me/repo.git",
      branch: "fix/auth",
      pat: "ghp_xxx",
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RemoteBranchNotFoundError);
    expect((error as Error).message).toContain('"fix/auth"');
    // The clone stays on the branch it had.
    expect(gitState.rawMock).not.toHaveBeenCalled();
  });

  // A re-check that loses its lock stops the fetch. The checkout is never cut
  // half-way: a half-written tree would make the next checkout fail.
  it("hands the abort signal to the fetch, not to the checkout", async () => {
    const controller = new AbortController();
    const { signal } = controller;

    await fetchLatest({
      projectId: "proj-f",
      url: "https://github.com/me/repo.git",
      branch: "main",
      pat: "ghp_xxx",
      signal,
    });

    controller.abort();
    expect(callOf("fetch").instance.options.abort?.aborted).toBe(true);
    expect(callOf("raw").instance.options.abort?.aborted).toBe(false);
  });

  it("checks nothing out when the signal aborts during the fetch", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    gitState.fetchMock.mockImplementationOnce(async () => {
      controller.abort(reason);
    });

    await expect(
      fetchLatest({
        projectId: "proj-f",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_xxx",
        signal: controller.signal,
      })
    ).rejects.toBe(reason);
    expect(gitState.rawMock).not.toHaveBeenCalled();
  });

  it("rejects with the abort reason when git dies of the abort", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    gitState.fetchMock.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new Error("Abort signal received");
    });

    await expect(
      fetchLatest({
        projectId: "proj-f",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_xxx",
        signal: controller.signal,
      })
    ).rejects.toBe(reason);
    expect(gitState.rawMock).not.toHaveBeenCalled();
  });

  it("sanitizes PAT out of error messages when fetch fails", async () => {
    gitState.fetchMock.mockRejectedValueOnce(
      new Error("remote: auth failed ghp_ShouldNotLeak123")
    );

    let caught: Error | null = null;
    try {
      await fetchLatest({
        projectId: "proj-f",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_ShouldNotLeak123",
      });
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).not.toContain("ShouldNotLeak123");
    expect(caught!.message).toContain("ghp_***");
  });
});

describe("repo-manager — listRemoteBranches", () => {
  beforeEach(() => {
    gitState.listRemoteMock.mockReset();
  });

  it("parses ls-remote output, strips refs/heads/, sorts alphabetically", async () => {
    gitState.listRemoteMock.mockResolvedValueOnce(
      [
        "abc123\trefs/heads/main",
        "def456\trefs/heads/develop",
        "ghi789\trefs/heads/feature/x",
      ].join("\n")
    );

    const branches = await listRemoteBranches({
      url: "https://github.com/me/repo.git",
      pat: "ghp_list",
    });

    expect(branches).toEqual(["develop", "feature/x", "main"]);
    expect(gitState.listRemoteMock).toHaveBeenCalledTimes(1);
    expect(gitState.listRemoteMock).toHaveBeenCalledWith([
      "--heads",
      "https://github.com/me/repo.git",
    ]);
    expectTokenOnlyInEnv(callOf("listRemote").instance, "ghp_list");
  });

  it("hands the abort signal to ls-remote", async () => {
    gitState.listRemoteMock.mockResolvedValueOnce("");
    const { signal } = new AbortController();

    await listRemoteBranches({ url: "https://github.com/me/repo.git", pat: "ghp_list", signal });

    expect(callOf("listRemote").instance.options.abort).toBe(signal);
  });

  it("returns empty array when no branches", async () => {
    gitState.listRemoteMock.mockResolvedValueOnce("");
    const branches = await listRemoteBranches({
      url: "https://github.com/me/empty.git",
      pat: "ghp_empty",
    });
    expect(branches).toEqual([]);
  });

  it("sanitizes PAT out of error messages when ls-remote fails", async () => {
    gitState.listRemoteMock.mockRejectedValueOnce(
      new Error("remote: auth failed for ghp_DoNotLeak4242")
    );

    let caught: Error | null = null;
    try {
      await listRemoteBranches({
        url: "https://github.com/me/repo.git",
        pat: "ghp_DoNotLeak4242",
      });
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).not.toContain("DoNotLeak4242");
    expect(caught!.message).toContain("ghp_***");
  });
});

describe("repo-manager — git errors mask every GitHub token prefix", () => {
  beforeEach(() => {
    gitState.listRemoteMock.mockReset();
  });

  it.each([["github_pat_"], ["ghp_"], ["gho_"], ["ghu_"], ["ghs_"], ["ghr_"]])(
    "masks a %s token in the error message",
    async (prefix) => {
      const token = `${prefix}Leak_Canary4242`;
      gitState.listRemoteMock.mockRejectedValueOnce(
        new Error(`remote: auth failed for ${token} on github.com`)
      );

      await expect(
        listRemoteBranches({ url: "https://github.com/me/repo.git", pat: token })
      ).rejects.toThrow(`remote: auth failed for ${prefix}*** on github.com`);
    }
  );

  it("masks the basic-auth user and the token after it", async () => {
    gitState.listRemoteMock.mockRejectedValueOnce(
      new Error("fatal: https://x-access-token:ghs_Leak_Canary4242@github.com/me/repo.git")
    );

    await expect(
      listRemoteBranches({ url: "https://github.com/me/repo.git", pat: "ghs_Leak_Canary4242" })
    ).rejects.toThrow("fatal: https://x-access-token:***@github.com/me/repo.git");
  });
});

describe("repo-manager — networkGit", () => {
  it("adds the token variables to the environment and allows only those", () => {
    void networkGit("/tmp/repos/proj-net", "ghs_net").raw(["status"]);

    const { instance } = callOf("raw");
    expect(instance.options.baseDir).toBe("/tmp/repos/proj-net");
    expectTokenOnlyInEnv(instance, "ghs_net");
  });

  it("gives git no permission and no environment without a token", () => {
    void networkGit(undefined, undefined).raw(["status"]);

    expectNoGitPermissions(callOf("raw").instance);
  });
});

// A clone sits at `<base>/<projectId>`, next to the folders the app reserves
// for itself. An id that names one of them, or leaves the base dir, would aim
// the recursive delete of a re-clone at other projects' files.
describe("repo-manager — the clone directory of a project id", () => {
  const INVALID_ID = "Invalid project id for a clone directory";

  beforeEach(() => {
    process.env.CLONE_BASE_DIR = "/tmp/repos";
    fsMocks.access.mockReset().mockResolvedValue(undefined);
    fsMocks.rm.mockReset().mockResolvedValue(undefined);
    fsMocks.mkdir.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.CLONE_BASE_DIR;
  });

  it("is <CLONE_BASE_DIR>/<projectId>", () => {
    expect(getGithubCloneDir("cmabc123xyz_-09")).toBe(join("/tmp/repos", "cmabc123xyz_-09"));
    // A reserved name inside an id is not the reserved folder.
    expect(getGithubCloneDir("fs1")).toBe(join("/tmp/repos", "fs1"));
  });

  it.each([
    "..", ".", "fs", "FS", "graphs", "Graphs", "checklist-trials", "Checklist-Trials",
    "a/b", "../p2", "",
  ])(
    "refuses the id %j",
    (id) => {
      expect(() => getGithubCloneDir(id)).toThrow(INVALID_ID);
    }
  );

  const remote = { url: "https://github.com/me/repo.git", branch: "main", pat: "ghp_xxx" };

  it.each<[string, () => Promise<unknown>]>([
    ["cloneRepo", () => cloneRepo({ projectId: "fs", ...remote })],
    ["fetchLatest", () => fetchLatest({ projectId: "fs", ...remote })],
    ["removeLocalClone", () => removeLocalClone("fs")],
    ["removeLocalClone", () => removeLocalClone("CHECKLIST-TRIALS")],
    ["localCloneExists", () => localCloneExists("fs")],
    [
      "resolveLocalPath",
      async () => resolveLocalPath({ id: "fs", repoType: "github_pat", repoPath: remote.url }),
    ],
  ])("%s refuses a reserved id before it touches the disk or git", async (_name, run) => {
    await expect(run()).rejects.toThrow(INVALID_ID);

    expect(fsMocks.mkdir).not.toHaveBeenCalled();
    expect(fsMocks.access).not.toHaveBeenCalled();
    expect(fsMocks.rm).not.toHaveBeenCalled();
    expect(gitState.configMock).not.toHaveBeenCalled();
    expect(gitState.calls).toEqual([]);
  });
});

// A clone made before symlinks were turned off can hold a link to a host file,
// and a fetch does not rewrite it. Such a clone counts as missing. These cases
// read the config of real repositories with the real git.
describe("repo-manager — a clone without core.symlinks=false", () => {
  const projectId = "proj-old";
  let restoreEnv: () => Promise<void>;
  let root: string;
  let cloneDir: string;

  function git(...args: string[]): void {
    execFileSync("git", args, { stdio: "pipe" });
  }

  beforeEach(async () => {
    restoreEnv = await scrubProcessEnv();
    root = await realFs.mkdtemp(join(tmpdir(), "vibeaudit-clone-config-"));
    process.env.CLONE_BASE_DIR = root;
    cloneDir = join(root, projectId);

    const { simpleGit } = await vi.importActual<typeof import("simple-git")>("simple-git");
    gitState.configMock.mockImplementation((args: string[]) => simpleGit(cloneDir).raw(args));
    fsMocks.access.mockReset().mockImplementation((path: string) => realFs.access(path));
    fsMocks.lstat.mockImplementation((path: string) => realFs.lstat(path));
    fsMocks.opendir.mockImplementation((path: string) => realFs.opendir(path));
    fsMocks.rm.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await realFs.rm(root, { recursive: true, force: true });
    await restoreEnv();
  });

  it("localCloneExists is false without the setting and true with it", async () => {
    git("init", "-q", cloneDir);
    expect(await localCloneExists(projectId)).toBe(false);

    git("-C", cloneDir, "config", "core.symlinks", "true");
    expect(await localCloneExists(projectId)).toBe(false);

    git("-C", cloneDir, "config", "core.symlinks", "false");
    expect(await localCloneExists(projectId)).toBe(true);
  });

  it("localCloneExists is false when there is no clone directory", async () => {
    expect(await localCloneExists(projectId)).toBe(false);
  });

  it("refuses a configured clone with an untracked symlink, even before a fetch", async () => {
    git("init", "-q", cloneDir);
    git("-C", cloneDir, "config", "core.symlinks", "false");
    await realFs.symlink("outside", join(cloneDir, "stray"));

    expect(await localCloneExists(projectId)).toBe(false);
    await expect(
      fetchLatest({ projectId, url: `file://${root}`, branch: "main", pat: "ghp_xxx" })
    ).rejects.toThrow(CloneMissingError);
    expect(gitState.calls).toEqual([]);
  });

  // The default clone base dir is inside the app's own checkout.
  it("does not take the setting from a repository above the clone directory", async () => {
    git("init", "-q", root);
    git("-C", root, "config", "core.symlinks", "false");
    await realFs.mkdir(cloneDir);

    expect(await localCloneExists(projectId)).toBe(false);
  });

  it("localCloneExists is false when git cannot read the clone's config", async () => {
    git("init", "-q", cloneDir);
    await realFs.writeFile(join(cloneDir, ".git", "config"), "[core\n");

    expect(await localCloneExists(projectId)).toBe(false);
  });

  it("fetchLatest reports the clone as missing and runs no command on it", async () => {
    git("init", "-q", cloneDir);

    await expect(
      fetchLatest({
        projectId,
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_xxx",
      })
    ).rejects.toThrow(CloneMissingError);
    expect(gitState.calls).toEqual([]);
  });

  it("cloneRepo replaces it with a clone that keeps the setting in its own config", async () => {
    const source = join(root, "source");
    git("init", "-q", "-b", "main", source);
    await realFs.symlink("/etc/hosts", join(source, "hosts-link"));
    git("-C", source, "add", "hosts-link");
    git(
      ...["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com"],
      ...["commit", "-q", "-m", "initial"]
    );
    const url = `file://${source}`;
    git("clone", "-q", "--", url, cloneDir);
    const link = join(cloneDir, "hosts-link");
    expect((await realFs.lstat(link)).isSymbolicLink()).toBe(true);
    fsMocks.rm.mockImplementation((path: string) =>
      realFs.rm(path, { recursive: true, force: true })
    );
    gitState.rawMock.mockReset().mockImplementation(async (args: string[]) => git(...args));

    await cloneRepo({ projectId, url, branch: "main", pat: "ghp_xxx" });

    const setting = execFileSync("git", ["-C", cloneDir, "config", "--get", "core.symlinks"]);
    expect(setting.toString().trim()).toBe("false");
    expect(await localCloneExists(projectId)).toBe(true);
    expect((await realFs.lstat(link)).isSymbolicLink()).toBe(false);
    expect(await realFs.readFile(link, "utf8")).toBe("/etc/hosts");
  });

  it("removeLocalClone still removes it", async () => {
    git("init", "-q", cloneDir);

    expect(await removeLocalClone(projectId)).toBe(true);
    expect(fsMocks.rm).toHaveBeenCalledWith(cloneDir, { recursive: true, force: true });
  });
});
