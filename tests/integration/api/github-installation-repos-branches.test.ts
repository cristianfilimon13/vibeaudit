import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

const mockInstallationFindFirst = vi.hoisted(() => vi.fn());
const mockInstallationUpdate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    githubInstallation: {
      findFirst: (...args: unknown[]) => mockInstallationFindFirst(...args),
      update: (...args: unknown[]) => mockInstallationUpdate(...args),
    },
  },
}));

const mockListBranches = vi.hoisted(() => vi.fn());
const mockWithInstallationAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({
  withInstallationAuth: (...args: unknown[]) => mockWithInstallationAuth(...args),
}));

// The repository list comes from the user's own GitHub token. The user-token
// module is mocked; the repo cache runs for real on the user's Octokit.
const mockWithGithubUserOctokit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/user-token", () => ({
  withGithubUserOctokit: (...args: unknown[]) => mockWithGithubUserOctokit(...args),
}));

const mockLog = vi.hoisted(() => ({
  apiCall: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ log: mockLog }));

import { GET as GET_REPOS } from "@/app/api/integrations/github/installations/[id]/repositories/route";
import { GET as GET_BRANCHES } from "@/app/api/integrations/github/installations/[id]/branches/route";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";

const SYNCED_AT = new Date("2026-12-01T10:00:00.000Z");

const repositories = [
  {
    id: "1001",
    nameWithOwner: "acme/app",
    defaultBranch: "main",
    private: true,
  },
];

// What the user's token lists now: one repository more than the cache.
const userRepositories = [
  { id: 1001, full_name: "acme/app", default_branch: "main", private: true },
  { id: 1002, full_name: "acme/docs", default_branch: "trunk", private: false },
];
const userRepositoriesCached = [
  { id: "1001", nameWithOwner: "acme/app", defaultBranch: "main", private: true },
  { id: "1002", nameWithOwner: "acme/docs", defaultBranch: "trunk", private: false },
];

const mockPaginate = vi.hoisted(() => vi.fn());
const userOctokit = { request: vi.fn(), paginate: mockPaginate };

function reposRequest(query = "") {
  return new NextRequest(`http://localhost/api/integrations/github/installations/inst-1/repositories${query}`);
}

const ownedInstallation = { params: Promise.resolve({ id: "inst-1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: "user-1" } });
  mockInstallationFindFirst.mockResolvedValue({
    installationId: 123n,
    repositories,
    repositoriesSyncedAt: SYNCED_AT,
  });
  mockInstallationUpdate.mockResolvedValue({});
  mockWithInstallationAuth.mockImplementation(
    (_id: unknown, _scope: unknown, fn: (octokit: unknown) => unknown) =>
      fn({ repos: { listBranches: mockListBranches } })
  );
  mockWithGithubUserOctokit.mockImplementation(
    async (_userId: string, fn: (octokit: unknown) => Promise<unknown>) => ({
      ok: true,
      value: await fn(userOctokit),
    })
  );
  mockPaginate.mockResolvedValue(userRepositories);
  mockListBranches.mockResolvedValue({
    data: [
      {
        name: "main",
        protected: true,
        commit: { sha: "sha-main", commit: { committer: { date: "2026-05-02" } } },
      },
      {
        name: "dev",
        protected: false,
        commit: { sha: "sha-dev", commit: { committer: { date: "2026-05-01" } } },
      },
    ],
  });
});

describe("GitHub installation repository APIs", () => {
  it("returns cached repositories for an owned installation with a synced list", async () => {
    const res = await GET_REPOS(reposRequest(), ownedInstallation);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.repositories).toEqual(repositories);
    expect(mockInstallationFindFirst).toHaveBeenCalledWith({
      where: { id: "inst-1", userId: "user-1", deletedAt: null },
      select: { installationId: true, repositories: true, repositoriesSyncedAt: true },
    });
    expect(mockWithGithubUserOctokit).not.toHaveBeenCalled();
    expect(mockInstallationUpdate).not.toHaveBeenCalled();
  });

  it("refreshes the list from the user's token when requested", async () => {
    const res = await GET_REPOS(reposRequest("?refresh=1"), ownedInstallation);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.repositories).toEqual(userRepositoriesCached);
    expect(mockWithGithubUserOctokit).toHaveBeenCalledWith("user-1", expect.any(Function));
    expect(mockPaginate).toHaveBeenCalledWith(
      "GET /user/installations/{installation_id}/repositories",
      { installation_id: 123, per_page: 100 }
    );
    expect(mockInstallationUpdate).toHaveBeenCalledWith({
      where: { installationId: 123n },
      data: {
        repositories: userRepositoriesCached,
        repositoriesSyncedAt: expect.any(Date),
      },
    });
    // The installation token, which sees every repository, is never asked.
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
  });

  it("refreshes on its own when the list was never synced", async () => {
    mockInstallationFindFirst.mockResolvedValueOnce({
      installationId: 123n,
      repositories: [],
      repositoriesSyncedAt: null,
    });

    const res = await GET_REPOS(reposRequest(), ownedInstallation);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.repositories).toEqual(userRepositoriesCached);
    expect(mockWithGithubUserOctokit).toHaveBeenCalledWith("user-1", expect.any(Function));
    expect(mockInstallationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(["github_not_linked", "github_reauth_required"] as const)(
    "answers 409 %s without the old list when the user's token cannot be used",
    async (reason) => {
      mockWithGithubUserOctokit.mockResolvedValueOnce({ ok: false, reason });

      const res = await GET_REPOS(reposRequest("?refresh=1"), ownedInstallation);

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: reason });
      expect(mockInstallationUpdate).not.toHaveBeenCalled();
    }
  );

  it("answers 503 github_unavailable when the token refresh cannot reach GitHub", async () => {
    mockWithGithubUserOctokit.mockRejectedValueOnce(
      new GithubUnavailableError("GitHub did not answer within 15000 ms")
    );

    const res = await GET_REPOS(reposRequest("?refresh=1"), ownedInstallation);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expect(mockInstallationUpdate).not.toHaveBeenCalled();
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it("answers 503 github_unavailable when GitHub fails the list with a 5xx", async () => {
    mockInstallationFindFirst.mockResolvedValueOnce({
      installationId: 123n,
      repositories,
      repositoriesSyncedAt: null,
    });
    mockPaginate.mockRejectedValueOnce(
      Object.assign(new Error("Bad Gateway"), { status: 502, response: { headers: {} } })
    );

    const res = await GET_REPOS(reposRequest(), ownedInstallation);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expect(mockInstallationUpdate).not.toHaveBeenCalled();
  });

  // An access answer from the user's token: the owner left the org, or a SAML
  // session is missing. A refusal the picker can explain, not a server error.
  it.each([
    ["403 (SAML enforcement)", 403, "Resource protected by organization SAML enforcement."],
    ["404", 404, "Not Found"],
  ] as const)(
    "answers 409 github_access_lost without the old list when GitHub refuses the list with a %s",
    async (_label, status, message) => {
      mockPaginate.mockRejectedValueOnce(
        Object.assign(new Error(message), {
          status,
          response: { headers: { "x-ratelimit-remaining": "4987" }, data: { message } },
        })
      );

      const res = await GET_REPOS(reposRequest("?refresh=1"), ownedInstallation);

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "github_access_lost" });
      expect(mockInstallationUpdate).not.toHaveBeenCalled();
      expect(mockLog.error).not.toHaveBeenCalled();
    }
  );

  it("answers 503 github_unavailable when GitHub answers the list with a secondary rate limit", async () => {
    const message =
      "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.";
    mockPaginate.mockRejectedValueOnce(
      Object.assign(new Error(message), {
        status: 403,
        response: { headers: { "x-ratelimit-remaining": "4987" }, data: { message } },
      })
    );

    const res = await GET_REPOS(reposRequest("?refresh=1"), ownedInstallation);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expect(mockInstallationUpdate).not.toHaveBeenCalled();
  });

  it("returns 403 for installations not owned by the caller", async () => {
    mockInstallationFindFirst.mockResolvedValueOnce(null);

    const res = await GET_REPOS(reposRequest(), {
      params: Promise.resolve({ id: "inst-other" }),
    });

    expect(res.status).toBe(403);
    expect(mockWithGithubUserOctokit).not.toHaveBeenCalled();
  });
});

describe("GitHub installation branch APIs", () => {
  it("returns first 100 branches for repos in the installation cache", async () => {
    const res = await GET_BRANCHES(
      new NextRequest(
        "http://localhost?repoFullName=acme%2Fapp"
      ),
      { params: Promise.resolve({ id: "inst-1" }) }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    // The branch list reads one repository: the token covers that repository only.
    expect(mockWithInstallationAuth).toHaveBeenCalledWith(
      123n,
      { kind: "repository", repositoryId: 1001n },
      expect.any(Function)
    );
    expect(mockListBranches).toHaveBeenCalledWith({
      owner: "acme",
      repo: "app",
      per_page: 100,
    });
    expect(body.branches).toEqual([
      { name: "main", sha: "sha-main", protected: true },
      { name: "dev", sha: "sha-dev", protected: false },
    ]);
  });

  it("returns 403 when repoFullName is not in the cache", async () => {
    const res = await GET_BRANCHES(
      new NextRequest(
        "http://localhost?repoFullName=other%2Frepo"
      ),
      { params: Promise.resolve({ id: "inst-1" }) }
    );

    expect(res.status).toBe(403);
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockListBranches).not.toHaveBeenCalled();
  });

  it("validates repoFullName", async () => {
    const res = await GET_BRANCHES(new NextRequest("http://localhost"), {
      params: Promise.resolve({ id: "inst-1" }),
    });
    expect(res.status).toBe(400);
  });
});
