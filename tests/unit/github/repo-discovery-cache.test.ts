import { describe, it, expect, vi, beforeEach } from "vitest";

// The repo-discovery cache is Redis-backed with a 60s TTL and a SET
// NX single-flight guard. Cache hit → no GitHub call; miss → call + cache; Redis
// outage → fail-open live call; two concurrent misses → single GitHub call.

const mockListForAuthenticatedUser = vi.hoisted(() => vi.fn());

vi.mock("@/lib/github/client", () => ({
  createUserOctokit: () => ({
    repos: {
      listForAuthenticatedUser: mockListForAuthenticatedUser,
      listForOrg: vi.fn(),
    },
  }),
}));

const redisState = vi.hoisted(() => ({ store: new Map<string, string>(), fail: false }));
const mockRedis = vi.hoisted(() => ({
  get: vi.fn(async (k: string) => {
    if (redisState.fail) throw new Error("redis down");
    return redisState.store.get(k) ?? null;
  }),
  set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
    if (redisState.fail) throw new Error("redis down");
    if (args.includes("NX") && redisState.store.has(k)) return null;
    redisState.store.set(k, v);
    return "OK";
  }),
  del: vi.fn(async (...keys: string[]) => {
    keys.forEach((k) => redisState.store.delete(k));
    return keys.length;
  }),
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mockRedis }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { discoverGitHubRepos } from "@/lib/github/repo-discovery";

beforeEach(() => {
  vi.clearAllMocks();
  redisState.store.clear();
  redisState.fail = false;
  mockListForAuthenticatedUser.mockResolvedValue({
    data: [
      {
        full_name: "acme/app",
        stargazers_count: 5,
        updated_at: "2026-05-01T00:00:00Z",
        default_branch: "main",
        language: "TypeScript",
        size: 100,
        archived: false,
        private: true,
      },
    ],
  });
});

describe("repo-discovery Redis cache", () => {
  it("serves a cache hit without calling GitHub", async () => {
    await discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });
    expect(mockListForAuthenticatedUser).toHaveBeenCalledTimes(1);

    await discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });
    expect(mockListForAuthenticatedUser).toHaveBeenCalledTimes(1); // served from cache
  });

  it("calls GitHub on a miss and writes the result to the cache with TTL", async () => {
    await discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });

    expect(mockListForAuthenticatedUser).toHaveBeenCalledTimes(1);
    const setCall = mockRedis.set.mock.calls.find(
      ([k]) => typeof k === "string" && k.startsWith("repo-discovery:")
    );
    expect(setCall).toBeDefined();
    expect(setCall).toContain("EX");
    expect(setCall).toContain(60);
  });

  it("fails open to a live GitHub call when Redis is down", async () => {
    redisState.fail = true;

    const result = await discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });

    expect(result.repos[0].nameWithOwner).toBe("acme/app");
    expect(mockListForAuthenticatedUser).toHaveBeenCalledTimes(1);
  });

  it("does NOT call GitHub when the lock is held and the cache is filled by the winner", async () => {
    // Simulate a concurrent winner: lock held + result already cached. The loser
    // polls the cache, finds the winner's result, and never calls GitHub.
    const cacheKey = "repo-discovery:user-1:::1:0";
    const lockKey = `lock:${cacheKey}`;
    const winnerValue = { repos: [{ nameWithOwner: "acme/winner" }], hasMore: false };
    // Lock is held but cache is initially empty (winner still fetching), so the
    // loser must poll rather than read on the first cache check.
    redisState.store.set(lockKey, "1");

    vi.useFakeTimers();
    try {
      const promise = discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });
      // Winner finishes and fills the cache; loser's first poll (500ms) finds it.
      redisState.store.set(cacheKey, JSON.stringify(winnerValue));
      await vi.advanceTimersByTimeAsync(600);
      const result = await promise;

      expect(result).toEqual(winnerValue);
      expect(mockListForAuthenticatedUser).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
