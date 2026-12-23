/**
 * The Change source path runs end to end inside the process. It covers the source
 * route, the real `checkCandidateGithubAccess`, the real `verifyRepoAccess`, the
 * real `withGithubUserOctokit` (stored Account row → decrypt → Octokit with the
 * deadline fetch), and the copy the Change source form shows for the code the
 * route sends.
 *
 * The route test (project-source-swap.test.ts) mocks the check. Here only the
 * database, the installation token mint and GitHub's HTTP answers are stubs.
 * GitHub is a route map on `globalThis.fetch` (tests/helpers/github-fetch-stub.ts):
 * a call to any other URL throws, so the test never reaches the network.
 */
import type { Octokit } from "@octokit/rest";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import {
  githubAccessErrorAction,
  githubAccessErrorMessage,
} from "@/lib/github/access-error-copy";
import {
  BOTH_READ,
  GITHUB_REFUSALS,
  GITHUB_USER_TOKEN,
  type GithubCall,
  type GithubRoutes,
  REPO_URL,
  repoBody,
  stubGithub,
} from "@tests/helpers/github-fetch-stub";

vi.mock("@/lib/logger", () => ({
  log: {
    apiCall: vi.fn(),
    auth: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockInstallationFindFirst = vi.hoisted(() => vi.fn());
const mockAccountFindUnique = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      update: (...a: unknown[]) => mockProjectUpdate(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
    },
    githubInstallation: {
      findFirst: (...a: unknown[]) => mockInstallationFindFirst(...a),
    },
    account: {
      findUnique: (...a: unknown[]) => mockAccountFindUnique(...a),
    },
  },
}));

const mockQueueAdd = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockQueueAdd }),
}));

// The installation token mint needs the App's private key and Redis. The stub
// hands the check a real Octokit on the stubbed fetch.
vi.mock("@/lib/github/app-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/app-client")>();
  const { installationOctokit } = await import("@tests/helpers/github-fetch-stub");
  return {
    ...original,
    withInstallationAuth: async <T,>(
      _installationId: unknown,
      _scope: unknown,
      fn: (octokit: Octokit) => Promise<T>
    ) => fn(installationOctokit()),
  };
});

import { PATCH } from "@/app/api/projects/[id]/source/route";

const USER_ID = "user-1";
const PROJECT_ID = "project-1";

/** The installation row: the route reads `id`, the check reads `installationId`. */
const INSTALLATION_ROW = { id: "inst-2", installationId: 4242n, suspendedAt: null };

let githubCalls: GithubCall[] = [];
const stub = (routes: GithubRoutes) => {
  githubCalls = stubGithub(routes);
};

async function changeSource(body: Record<string, unknown> = {}) {
  const res = await PATCH(
    new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/source`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repoType: "github_app",
        repoPath: "https://github.com/acme/widget",
        installationId: INSTALLATION_ROW.id,
        ...body,
      }),
    }),
    { params: Promise.resolve({ id: PROJECT_ID }) }
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Nothing was saved and no clone started. */
function expectNothingSaved() {
  expect(mockProjectUpdate).not.toHaveBeenCalled();
  expect(mockQueueAdd).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: USER_ID } });
  mockProjectFindFirst.mockResolvedValue({
    id: PROJECT_ID,
    repoType: "github_app",
    repoPath: "https://github.com/acme/widget",
    installationId: "inst-1",
    githubRepoId: 101n,
    lastIndexedSha: "abc123",
  });
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockInstallationFindFirst.mockResolvedValue(INSTALLATION_ROW);
  mockAccountFindUnique.mockResolvedValue({
    id: "acct-1",
    access_token: encryptOAuthToken(GITHUB_USER_TOKEN),
    expires_at: null,
  });
  mockProjectUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: PROJECT_ID,
    repoType: data.repoType,
    repoPath: data.repoPath,
    installationId: data.installationId,
    githubRepoId: data.githubRepoId,
    disconnectedAt: data.disconnectedAt,
    repoStatus: data.repoStatus,
    repoCloneError: data.repoCloneError,
    lastIndexedSha: "abc123",
  }));
  mockQueueAdd.mockResolvedValue({});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PATCH /api/projects/[id]/source → GitHub access check → form copy", () => {
  it("saves the source with the id GitHub returned and starts a clone when both tokens read the repository", async () => {
    stub(BOTH_READ);

    const res = await changeSource();

    expect(res.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: PROJECT_ID, userId: USER_ID, deletedAt: null },
        data: expect.objectContaining({ installationId: "inst-2", githubRepoId: 101n }),
      })
    );
    expect(mockQueueAdd).toHaveBeenCalledOnce();
    expect(githubCalls).toEqual([
      { token: "user", url: REPO_URL },
      { token: "installation", url: REPO_URL },
    ]);
  });

  it("checks the picked installation of the signed-in user, with the user's decrypted token", async () => {
    stub(BOTH_READ);

    await changeSource();

    // The route reads the row, then the check reads it again for the GitHub id.
    expect(mockInstallationFindFirst).toHaveBeenCalledTimes(2);
    expect(mockInstallationFindFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "inst-2", userId: USER_ID, deletedAt: null },
      })
    );
    expect(mockAccountFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_provider: { userId: USER_ID, provider: "github" } },
      })
    );
    expect(githubCalls[0]?.token).toBe("user");
  });

  it.each(GITHUB_REFUSALS)("saves nothing when %s", async (_case, routes, kind) => {
    stub(routes);

    const res = await changeSource();

    const expected =
      kind === "unavailable"
        ? { status: 503, body: { error: "github_unavailable" } }
        : { status: 400, body: { error: "repo_not_in_installation" } };
    expect(res).toEqual(expected);
    expectNothingSaved();
    // The form has a sentence for every code the route sends.
    expect(githubAccessErrorMessage(res.body.error as string, { context: "source" })).not.toBeNull();
  });

  it("tells the user nothing was saved when GitHub is unavailable", async () => {
    stub({ user: { [REPO_URL]: "network" } });

    const res = await changeSource();

    expect(res.status).toBe(503);
    expect(githubAccessErrorMessage(res.body.error as string, { context: "source" })).toContain(
      "nothing was saved"
    );
  });

  it("refuses a client repository id that is not the repository at the path", async () => {
    stub({ user: { [REPO_URL]: { status: 200, body: repoBody(101) } } });

    const res = await changeSource({ githubRepoId: "999" });

    expect(res).toEqual({ status: 400, body: { error: "repo_not_in_installation" } });
    // The user's answer already contradicts the id: the installation is not asked.
    expect(githubCalls).toEqual([{ token: "user", url: REPO_URL }]);
    expectNothingSaved();
  });

  it("refuses with different_repo when GitHub says the path now holds another repository", async () => {
    stub({
      user: { [REPO_URL]: { status: 200, body: repoBody(555) } },
      installation: { [REPO_URL]: { status: 200, body: repoBody(555) } },
    });

    const res = await changeSource();

    expect(res).toEqual({ status: 409, body: { error: "different_repo" } });
    expectNothingSaved();
  });

  it("asks to connect GitHub when the user has no GitHub account row, without a GitHub call", async () => {
    stub({});
    mockAccountFindUnique.mockResolvedValue(null);

    const res = await changeSource();

    expect(res).toEqual({ status: 409, body: { error: "github_not_linked" } });
    expect(githubCalls).toEqual([]);
    expectNothingSaved();
    expect(githubAccessErrorAction(res.body.error as string)).toBe("Connect GitHub");
  });

  it("asks to reconnect GitHub when the stored token cannot be decrypted, without a GitHub call", async () => {
    stub({});
    mockAccountFindUnique.mockResolvedValue({
      id: "acct-1",
      access_token: "v2:not-a-token-this-secret-wrote",
      expires_at: null,
    });

    const res = await changeSource();

    expect(res).toEqual({ status: 409, body: { error: "github_reauth_required" } });
    expect(githubCalls).toEqual([]);
    expectNothingSaved();
    expect(githubAccessErrorAction(res.body.error as string)).toBe("Reconnect GitHub");
  });

  it("answers installation_not_owned with the source wording when the row goes away between the two reads", async () => {
    stub({});
    mockInstallationFindFirst.mockResolvedValueOnce(INSTALLATION_ROW).mockResolvedValueOnce(null);

    const res = await changeSource();

    expect(res).toEqual({ status: 409, body: { error: "installation_not_owned" } });
    expect(githubCalls).toEqual([]);
    expectNothingSaved();
    expect(githubAccessErrorMessage("installation_not_owned", { context: "source" })).toContain(
      "Pick one of your own installations"
    );
  });

  it("forbids another user's installation, without a GitHub call", async () => {
    stub({});
    mockInstallationFindFirst.mockResolvedValue(null);

    const res = await changeSource({ installationId: "inst-of-someone-else" });

    expect(res.status).toBe(403);
    expect(mockInstallationFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "inst-of-someone-else", userId: USER_ID, deletedAt: null },
      })
    );
    expect(githubCalls).toEqual([]);
    expectNothingSaved();
  });

  it("answers 404 for another user's project, without a GitHub call", async () => {
    stub({});
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await changeSource();

    expect(res.status).toBe(404);
    expect(mockProjectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PROJECT_ID, userId: USER_ID, deletedAt: null } })
    );
    expect(githubCalls).toEqual([]);
    expectNothingSaved();
  });

  it("answers 401 without a session", async () => {
    stub({});
    mockGetAuthSession.mockResolvedValue(null);

    const res = await changeSource();

    expect(res.status).toBe(401);
    expect(githubCalls).toEqual([]);
    expectNothingSaved();
  });
});

vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: async () => null }));

vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLockStrict: async () => ({ status: "idle" }) }));
