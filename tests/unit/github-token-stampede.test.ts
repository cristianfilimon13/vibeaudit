import { describe, it, expect, vi, beforeEach } from "vitest";

// getInstallationToken serializes concurrent mints behind a SET NX lock so
// N workers hitting a cold cache for the same scope fan out to exactly ONE
// GitHub App Auth call. The lock sits next to the cache key of the scope, so two
// scopes never wait on each other. These tests use an in-memory Redis fake with
// NX semantics.

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@octokit/auth-app", () => ({ createAppAuth: () => mockAuth }));
vi.mock("@octokit/rest", () => ({ Octokit: class {} }));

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

import {
  decryptInstallationToken,
  encryptInstallationToken,
} from "@/lib/crypto/installation-token-encryption";
import { getInstallationToken } from "@/lib/github/app-client";

const repositoryScope = { kind: "repository", repositoryId: 7n } as const;
const installationScope = { kind: "installation" } as const;
const cacheKey = "gh:install:42:g0:repo:7:token";
const lockKey = `${cacheKey}:lock`;
const installationCacheKey = "gh:install:42:g0:token";

beforeEach(() => {
  vi.clearAllMocks();
  redisState.store.clear();
  mockAuth.mockResolvedValue({ type: "token", tokenType: "installation", token: "minted-token" });
});

describe("getInstallationToken single-flight", () => {
  it("returns the cached token without minting or locking", async () => {
    redisState.store.set(cacheKey, encryptInstallationToken("cached-token"));

    const token = await getInstallationToken(42, repositoryScope);

    expect(token).toBe("cached-token");
    expect(mockAuth).not.toHaveBeenCalled();
    expect(mockRedis.set).not.toHaveBeenCalled(); // no lock taken on a cache hit
  });

  it("mints once on a cold cache, caches the token, and releases the lock", async () => {
    const token = await getInstallationToken(42, repositoryScope);

    expect(token).toBe("minted-token");
    expect(mockAuth).toHaveBeenCalledTimes(1);
    // Token cached (encrypted) under the scope's key; lock acquired then released.
    expect(mockRedis.set).toHaveBeenCalledWith(lockKey, "1", "EX", 30, "NX");
    expect(decryptInstallationToken(redisState.store.get(cacheKey)!)).toBe("minted-token");
    expect(redisState.store.has(lockKey)).toBe(false); // released in finally
  });

  it("does NOT mint when the lock is held and another caller has filled the cache", async () => {
    // Simulate a concurrent winner: lock held + token already written.
    redisState.store.set(lockKey, "1");
    redisState.store.set(cacheKey, encryptInstallationToken("winner-token"));

    vi.useFakeTimers();
    try {
      const promise = getInstallationToken(42, repositoryScope);
      await vi.advanceTimersByTimeAsync(600); // first poll after 500ms finds the token
      const token = await promise;
      expect(token).toBe("winner-token");
      expect(mockAuth).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("mints once per scope when concurrent callers share a cold cache", async () => {
    mockAuth.mockImplementation(async (options: { repositoryIds?: number[] }) => ({
      type: "token",
      tokenType: "installation",
      token: options.repositoryIds ? "repository-token" : "installation-token",
    }));

    vi.useFakeTimers();
    try {
      const all = Promise.all([
        getInstallationToken(42, repositoryScope),
        getInstallationToken(42, repositoryScope),
        getInstallationToken(42, installationScope),
        getInstallationToken(42, installationScope),
      ]);
      await vi.advanceTimersByTimeAsync(600);
      const tokens = await all;

      expect(tokens).toEqual([
        "repository-token",
        "repository-token",
        "installation-token",
        "installation-token",
      ]);
      expect(mockAuth).toHaveBeenCalledTimes(2);
      expect(mockRedis.set).toHaveBeenCalledWith(lockKey, "1", "EX", 30, "NX");
      expect(mockRedis.set).toHaveBeenCalledWith(
        `${installationCacheKey}:lock`,
        "1",
        "EX",
        30,
        "NX"
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait on the lock of another repository", async () => {
    redisState.store.set(lockKey, "1");

    const token = await getInstallationToken(42, { kind: "repository", repositoryId: 8n });

    expect(token).toBe("minted-token");
    expect(mockAuth).toHaveBeenCalledTimes(1);
    expect(mockRedis.set).toHaveBeenCalledWith(
      "gh:install:42:g0:repo:8:token:lock",
      "1",
      "EX",
      30,
      "NX"
    );
    expect(redisState.store.has("gh:install:42:g0:repo:8:token")).toBe(true);
    expect(redisState.store.get(lockKey)).toBe("1");
  });
});
