import { describe, it, expect, vi, beforeEach } from "vitest";

// No executable may start in a unit case with a real remote URL.
const runGit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/git-process", () => ({ runGitInGroup: runGit }));
const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn(async () => undefined),
  access: vi.fn(async () => {
    throw new Error("not found"); // target dir absent → no pre-clone rm
  }),
  rm: vi.fn(async () => undefined),
  statfs: vi.fn(async () => ({ bsize: 4096, bavail: 1_000_000_000 })),
}));
vi.mock("fs/promises", () => ({ ...fsMocks, default: fsMocks }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ CLONE_BASE_DIR: "/tmp/test-repos" }),
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/crypto/token-encryption", () => ({
  maskToken: () => "ghp_***",
  credentialPrefixForLog: () => "ghp_",
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ set: vi.fn(), get: vi.fn(), del: vi.fn(), exists: vi.fn() }),
}));

const withInstallationAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({ withInstallationAuth }));

import {
  cloneRepo,
  getRepoSizeKb,
  MAX_CLONE_SIZE_KB,
} from "@/lib/github/repo-manager";

beforeEach(() => {
  vi.clearAllMocks();
  runGit.mockImplementation((_args, { signal }: { signal: AbortSignal }) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })
  );
});

describe("clone wall-clock deadline", () => {
  it("aborts a clone that exceeds the 9-minute wall-clock deadline", async () => {
    vi.useFakeTimers();
    try {
      const promise = cloneRepo({
        projectId: "p1",
        url: "https://github.com/acme/app.git",
        branch: "main",
        pat: "ghp_token",
      });
      const expectation = expect(promise).rejects.toThrow(/wall-clock deadline/);
      await vi.advanceTimersByTimeAsync(9 * 60 * 1000 + 50);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a clone when canceled before starting", async () => {
    const reason = new Error("canceled");
    await expect(cloneRepo({
      projectId: "p1",
      url: "https://github.com/acme/app.git",
      branch: "main",
      pat: "ghp_token",
      signal: AbortSignal.abort(reason),
    })).rejects.toBe(reason);
    expect(runGit).not.toHaveBeenCalled();
    expect(fsMocks.rm).not.toHaveBeenCalled();
  });
});

describe("getRepoSizeKb + size guard", () => {
  it("resolves repo size and repo id through withInstallationAuth", async () => {
    const octokit = {
      repos: { get: vi.fn(async () => ({ data: { size: 1234, id: 987654321 } })) },
    };
    withInstallationAuth.mockImplementation(
      (_id: unknown, _scope: unknown, fn: (o: unknown) => Promise<unknown>) => fn(octokit)
    );

    const repo = await getRepoSizeKb(42, "acme", "app");

    expect(repo).toEqual({ sizeKb: 1234, id: 987654321n });
    expect(octokit.repos.get).toHaveBeenCalledWith({ owner: "acme", repo: "app" });
    // The repository id is not known before this read: the token covers the
    // installation with metadata only.
    expect(withInstallationAuth).toHaveBeenCalledWith(
      42,
      { kind: "installation" },
      expect.any(Function)
    );
  });

  it("flags a repo over the 2 GB cap via MAX_CLONE_SIZE_KB", () => {
    expect(MAX_CLONE_SIZE_KB).toBe(2 * 1024 * 1024);
    expect(2_097_153 > MAX_CLONE_SIZE_KB).toBe(true);
    expect(2_097_152 > MAX_CLONE_SIZE_KB).toBe(false);
  });
});
