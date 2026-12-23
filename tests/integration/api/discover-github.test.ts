import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockUserFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...args: unknown[]) => mockUserFindUnique(...args) },
  },
}));

const mockDecryptToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crypto/token-encryption", () => ({
  decryptToken: (...args: unknown[]) => mockDecryptToken(...args),
}));

const mockDiscoverGitHubRepos = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-discovery", () => ({
  discoverGitHubRepos: (...args: unknown[]) => mockDiscoverGitHubRepos(...args),
}));

import { GET } from "@/app/api/projects/discover/github/route";

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
  mockDecryptToken.mockReturnValue("ghp_token");
  mockDiscoverGitHubRepos.mockResolvedValue({ repos: [], hasMore: false });
});

describe("GET /api/projects/discover/github", () => {
  it("returns NO_GITHUB_TOKEN when missing token", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: null });
    const res = await GET(new NextRequest("http://localhost/api/projects/discover/github"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "No GitHub token configured",
      code: "NO_GITHUB_TOKEN",
    });
  });

  it("passes paging and query to discovery", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/projects/discover/github?q=app&page=2")
    );
    expect(res.status).toBe(200);
    expect(mockDiscoverGitHubRepos).toHaveBeenCalledWith("user-1", {
      pat: "ghp_token",
      org: null,
      q: "app",
      page: 2,
      includeArchived: false,
    });
  });
});
