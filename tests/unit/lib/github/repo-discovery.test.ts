import { beforeEach, describe, expect, it, vi } from "vitest";

const mockListForAuthenticatedUser = vi.hoisted(() => vi.fn());

vi.mock("@/lib/github/client", () => ({
  createUserOctokit: () => ({
    repos: {
      listForAuthenticatedUser: mockListForAuthenticatedUser,
      listForOrg: vi.fn(),
    },
  }),
}));

// The discovery cache is Redis-backed. In-memory Redis fake
// with NX + SCAN semantics so the caching assertions below still hold.
const redisState = vi.hoisted(() => ({ store: new Map<string, string>() }));
const mockRedis = vi.hoisted(() => ({
  get: vi.fn(async (k: string) => redisState.store.get(k) ?? null),
  set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
    if (args.includes("NX") && redisState.store.has(k)) return null;
    redisState.store.set(k, v);
    return "OK";
  }),
  del: vi.fn(async (...keys: string[]) => {
    keys.forEach((k) => redisState.store.delete(k));
    return keys.length;
  }),
  scan: vi.fn(async (_cursor: string, _match: string, pattern: string) => {
    const prefix = pattern.replace(/\*$/, "");
    const keys = [...redisState.store.keys()].filter((k) => k.startsWith(prefix));
    return ["0", keys] as [string, string[]];
  }),
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mockRedis }));

import {
  clearRepoDiscoveryCache,
  discoverGitHubRepos,
} from "@/lib/github/repo-discovery";

beforeEach(async () => {
  vi.clearAllMocks();
  redisState.store.clear();
  await clearRepoDiscoveryCache();
  mockListForAuthenticatedUser.mockResolvedValue({
    data: [
      {
        full_name: "acme/app",
        stargazers_count: 12,
        updated_at: "2026-05-01T00:00:00Z",
        default_branch: "main",
        language: "TypeScript",
        size: 123,
        archived: false,
      },
      {
        full_name: "acme/legacy",
        stargazers_count: 1,
        updated_at: "2026-04-01T00:00:00Z",
        default_branch: "master",
        language: "JavaScript",
        size: 456,
        archived: true,
      },
    ],
  });
});

describe("discoverGitHubRepos", () => {
  it("maps GitHub repos and caches for identical queries", async () => {
    const first = await discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });
    const second = await discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });

    expect(first).toEqual(second);
    expect(first.repos[0]).toEqual({
      nameWithOwner: "acme/app",
      stars: 12,
      updatedAt: "2026-05-01T00:00:00Z",
      defaultBranch: "main",
      language: "TypeScript",
      sizeKb: 123,
      archived: false,
      private: true,
    });
    expect(mockListForAuthenticatedUser).toHaveBeenCalledTimes(1);
  });

  it("filters archived repos by default and keeps cache keys distinct", async () => {
    const hidden = await discoverGitHubRepos("user-1", { pat: "ghp_token", page: 1 });
    const visible = await discoverGitHubRepos("user-1", {
      pat: "ghp_token",
      page: 1,
      includeArchived: true,
    });

    expect(hidden.repos.map((repo) => repo.nameWithOwner)).toEqual(["acme/app"]);
    expect(visible.repos.map((repo) => repo.nameWithOwner)).toEqual([
      "acme/app",
      "acme/legacy",
    ]);
    expect(mockListForAuthenticatedUser).toHaveBeenCalledTimes(2);
  });
});
