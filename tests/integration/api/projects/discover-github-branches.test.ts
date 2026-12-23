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

const mockDiscoverGitHubBranches = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/branch-discovery", () => ({
  discoverGitHubBranches: (...args: unknown[]) => mockDiscoverGitHubBranches(...args),
}));

import { GET } from "@/app/api/projects/discover/github/branches/route";

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
  mockDecryptToken.mockReturnValue("ghp_token");
  mockDiscoverGitHubBranches.mockResolvedValue({
    branches: ["develop", "main"],
    defaultBranch: "main",
  });
});

describe("GET /api/projects/discover/github/branches", () => {
  it("returns 401 for unauthenticated requests", async () => {
    mockGetAuthSession.mockResolvedValueOnce(null);
    const res = await GET(
      new NextRequest("http://localhost/api/projects/discover/github/branches?url=https://github.com/acme/app")
    );
    expect(res.status).toBe(401);
  });

  it("returns validation error for invalid GitHub urls", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/projects/discover/github/branches?url=https://gitlab.com/acme/app")
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Validation failed");
  });

  it("returns NO_GITHUB_TOKEN when PAT is missing", async () => {
    mockUserFindUnique.mockResolvedValueOnce({ githubTokenEncrypted: null });
    const res = await GET(
      new NextRequest("http://localhost/api/projects/discover/github/branches?url=https://github.com/acme/app")
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "No GitHub token configured",
      code: "NO_GITHUB_TOKEN",
    });
  });

  it("returns branches and default branch", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/projects/discover/github/branches?url=https://github.com/acme/app")
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      branches: ["develop", "main"],
      defaultBranch: "main",
    });
    expect(mockDiscoverGitHubBranches).toHaveBeenCalledWith("user-1", {
      url: "https://github.com/acme/app",
      pat: "ghp_token",
    });
  });
});
