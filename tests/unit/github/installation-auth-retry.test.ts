import { describe, it, expect, vi, beforeEach } from "vitest";

// withInstallationAuth runs an App-authenticated call; on a 401 it
// invalidates the cached tokens of the installation, re-mints, and retries
// exactly once. A second 401 → SourceDisconnectedError (no loop). Non-401 errors
// pass through untouched.

vi.mock("@octokit/rest", () => ({ Octokit: class {} }));
const mockAuth = vi.hoisted(() =>
  vi.fn(async () => ({ type: "token", tokenType: "installation", token: "minted-token" }))
);
vi.mock("@octokit/auth-app", () => ({ createAppAuth: () => mockAuth }));
vi.mock("@/lib/env", () => ({
  isGithubAppEnabled: () => true,
  getGithubAppPrivateKey: () => "pk",
  validateEnv: () => ({
    GITHUB_APP_ID: "1",
    GITHUB_APP_CLIENT_ID: "cid",
    GITHUB_APP_CLIENT_SECRET: "secret",
  }),
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const redisState = vi.hoisted(() => ({ store: new Map<string, string>() }));
const mockRedis = vi.hoisted(() => ({
  get: vi.fn(async (k: string) => redisState.store.get(k) ?? null),
  set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
    if (args.includes("NX") && redisState.store.has(k)) return null;
    redisState.store.set(k, v);
    return "OK";
  }),
  del: vi.fn(async (k: string) => {
    redisState.store.delete(k);
    return 1;
  }),
  incr: vi.fn(async (k: string) => {
    const next = Number(redisState.store.get(k) ?? "0") + 1;
    redisState.store.set(k, String(next));
    return next;
  }),
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mockRedis }));

import { encryptInstallationToken } from "@/lib/crypto/installation-token-encryption";
import { withInstallationAuth } from "@/lib/github/app-client";
import { SourceDisconnectedError } from "@/lib/github/errors";

const scope = { kind: "repository", repositoryId: 7n } as const;
const cacheKey = "gh:install:42:g0:repo:7:token";
const generationKey = "gh:install:42:gen";

function unauthorized() {
  return Object.assign(new Error("Bad credentials"), { status: 401 });
}

beforeEach(() => {
  vi.clearAllMocks();
  redisState.store.clear();
  // cache hit → no mint needed
  redisState.store.set(cacheKey, encryptInstallationToken("cached-token"));
});

describe("withInstallationAuth 401 retry", () => {
  it("re-mints and retries once when the call 401s a single time", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(unauthorized())
      .mockResolvedValueOnce("ok");

    const result = await withInstallationAuth(42, scope, fn);

    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
    // The generation moved between attempts, so the retry read a new key and minted.
    expect(mockRedis.incr).toHaveBeenCalledWith(generationKey);
    expect(mockAuth).toHaveBeenCalledTimes(1);
    expect(mockAuth).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryIds: [7], permissions: { contents: "read" } })
    );
    expect(redisState.store.has("gh:install:42:g1:repo:7:token")).toBe(true);
  });

  it("throws SourceDisconnectedError after a second 401 (no infinite loop)", async () => {
    const fn = vi.fn().mockRejectedValue(unauthorized());

    await expect(withInstallationAuth(42, scope, fn)).rejects.toBeInstanceOf(
      SourceDisconnectedError
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("passes non-401 errors through without retrying", async () => {
    const serverErr = Object.assign(new Error("boom"), { status: 500 });
    const fn = vi.fn().mockRejectedValue(serverErr);

    await expect(withInstallationAuth(42, scope, fn)).rejects.toThrow("boom");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(mockRedis.incr).not.toHaveBeenCalled();
  });

  it("uses context.projectId in the disconnect error when provided", async () => {
    const fn = vi.fn().mockRejectedValue(unauthorized());

    await expect(
      withInstallationAuth(42, scope, fn, { projectId: "proj-9" })
    ).rejects.toMatchObject({ message: expect.stringContaining("proj-9") });
  });
});
