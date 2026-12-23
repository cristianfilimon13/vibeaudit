/**
 * The audit launch path runs end to end inside the process. It covers the runs route,
 * `resolveLaunchGate`, the real `checkProjectGithubAccess`, the real
 * `withGithubUserOctokit` (stored Account row → decrypt → Octokit with the
 * deadline fetch), and the copy the page shows for the code the route sends.
 *
 * The per-slice tests each mock the other side of this chain. Here only the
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
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), auth: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockAccountFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: async () => false,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: async () => [{ runNumber: 1 }],
    $transaction(write: (tx: unknown) => unknown) { return write(this); },
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    account: {
      findUnique: (...a: unknown[]) => mockAccountFindUnique(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      findMany: async () => [],
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
      findUnique: async () => null,
    },
    apiUsage: {
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
    },
  },
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock("@/lib/queue/audit-queue", () => ({ getAuditQueue: () => ({ add: mockQueueAdd }) }));
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockQueueAdd }),
}));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: mockQueueAdd }),
}));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: mockQueueAdd }),
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli", backend: "claude_cli", source: "auto" }),
}));

vi.mock("@/lib/audit/anthropic-key", () => ({
  checkByokKeyPreflight: async () => ({ ok: true }),
}));

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: async () => ({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  }),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: 10,
  }),
}));

vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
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

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";

const USER_ID = "user-1";

let githubCalls: GithubCall[] = [];
const stub = (routes: GithubRoutes) => {
  githubCalls = stubGithub(routes);
};

/**
 * One row for both readers: the route reads the whole project, the access check
 * reads its select. A ready GitHub App project of user-1, installed by user-1.
 */
function appProject(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    userId: USER_ID,
    name: "Widget",
    repoType: "github_app",
    repoPath: "https://github.com/acme/widget",
    branch: "main",
    githubRepoId: 101n,
    disconnectedAt: null,
    disconnectReason: null,
    useByok: false,
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    deletedAt: null,
    installation: {
      installationId: 4242n,
      userId: USER_ID,
      suspendedAt: null,
      deletedAt: null,
    },
    ...overrides,
  };
}

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://localhost/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });

async function launch() {
  const res = await POST(makeReq(), makeCtx("p1"));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  githubCalls = [];
  mockGetAuthSession.mockResolvedValue({ user: { id: USER_ID, role: "USER" } });
  mockProjectFindFirst.mockResolvedValue(appProject());
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockAccountFindUnique.mockResolvedValue({
    id: "acct-1",
    access_token: encryptOAuthToken(GITHUB_USER_TOKEN),
    expires_at: null,
  });
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-1",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/projects/[id]/runs → GitHub access check → page copy", () => {
  it("starts the run when the user's token and the installation both read the repository", async () => {
    stub(BOTH_READ);

    const { status } = await launch();

    expect(status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledOnce();
    // The user's token is read first, then the installation's.
    expect(githubCalls).toEqual([
      { token: "user", url: REPO_URL },
      { token: "installation", url: REPO_URL },
    ]);
  });

  it("decrypts the stored token and sends it to GitHub, not the stored ciphertext", async () => {
    stub(BOTH_READ);
    const stored = encryptOAuthToken(GITHUB_USER_TOKEN);
    mockAccountFindUnique.mockResolvedValue({ id: "acct-1", access_token: stored, expires_at: null });

    await launch();

    expect(mockAccountFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_provider: { userId: USER_ID, provider: "github" } },
      })
    );
    expect(githubCalls[0]?.token).toBe("user");
  });

  it.each(GITHUB_REFUSALS)("refuses the launch when %s", async (_case, routes, kind) => {
    stub(routes);

    const res = await launch();

    const expected =
      kind === "unavailable"
        ? { status: 503, body: { error: "github_unavailable" } }
        : { status: 409, body: { error: "github_access_lost" } };
    expect(res).toEqual(expected);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    // The page has a sentence for every code the route sends.
    expect(githubAccessErrorMessage(res.body.error as string)).not.toBeNull();
  });

  it("refuses the launch with github_repo_changed when the path now holds another repository", async () => {
    stub({ user: { [REPO_URL]: { status: 200, body: repoBody(999) } } });

    const res = await launch();

    expect(res).toEqual({ status: 409, body: { error: "github_repo_changed" } });
    expect(githubCalls).toEqual([{ token: "user", url: REPO_URL }]);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(githubAccessErrorMessage("github_repo_changed")).not.toBeNull();
  });

  it("asks to connect GitHub when the user has no GitHub account row, without a GitHub call", async () => {
    stub({});
    mockAccountFindUnique.mockResolvedValue(null);

    const res = await launch();

    expect(res).toEqual({ status: 409, body: { error: "github_not_linked" } });
    expect(githubCalls).toEqual([]);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(githubAccessErrorAction(res.body.error as string)).toBe("Connect GitHub");
  });

  it("asks to reconnect GitHub when the stored token cannot be decrypted, without a GitHub call", async () => {
    stub({});
    mockAccountFindUnique.mockResolvedValue({
      id: "acct-1",
      access_token: "v2:not-a-token-this-secret-wrote",
      expires_at: null,
    });

    const res = await launch();

    expect(res).toEqual({ status: 409, body: { error: "github_reauth_required" } });
    expect(githubCalls).toEqual([]);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(githubAccessErrorAction(res.body.error as string)).toBe("Reconnect GitHub");
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "the installation belongs to another user",
      { installation: { installationId: 4242n, userId: "user-2", suspendedAt: null, deletedAt: null } },
      "installation_not_owned",
    ],
    [
      "the installation is suspended",
      {
        installation: {
          installationId: 4242n,
          userId: USER_ID,
          suspendedAt: new Date("2026-12-01T00:00:00Z"),
          deletedAt: null,
        },
      },
      "installation_suspended",
    ],
    ["the project has no stored repository id", { githubRepoId: null }, "github_repo_changed"],
  ])("refuses the launch without a GitHub call when %s", async (_case, overrides, code) => {
    stub({});
    mockProjectFindFirst.mockResolvedValue(appProject(overrides));

    const res = await launch();

    expect(res).toEqual({ status: 409, body: { error: code } });
    expect(githubCalls).toEqual([]);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(githubAccessErrorMessage(code)).not.toBeNull();
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      "the project is disconnected",
      { disconnectedAt: new Date("2026-12-01T00:00:00Z"), disconnectReason: "REPO_REMOVED" },
      "REPO_REMOVED",
    ],
    [
      "the project is disconnected with no stored reason",
      { disconnectedAt: new Date("2026-12-01T00:00:00Z"), disconnectReason: null },
      "INSTALLATION_REMOVED",
    ],
  ])("answers source_disconnected with the reason when %s", async (_case, overrides, reason) => {
    stub({});
    mockProjectFindFirst.mockResolvedValue(appProject(overrides));

    const res = await launch();

    expect(res).toEqual({ status: 409, body: { error: "source_disconnected", reason } });
    expect(githubCalls).toEqual([]);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it("answers source_disconnected when the installation row was removed", async () => {
    stub({});
    mockProjectFindFirst.mockResolvedValue(
      appProject({
        installation: {
          installationId: 4242n,
          userId: USER_ID,
          suspendedAt: null,
          deletedAt: new Date("2026-12-01T00:00:00Z"),
        },
      })
    );

    const res = await launch();

    expect(res).toEqual({
      status: 409,
      body: { error: "source_disconnected", reason: "INSTALLATION_REMOVED" },
    });
    expect(githubCalls).toEqual([]);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it("never checks GitHub for a project on a token or a folder", async () => {
    stub({});
    mockProjectFindFirst.mockResolvedValue(
      appProject({ repoType: "filesystem", repoPath: "/repos/widget", installation: null })
    );

    const { status } = await launch();

    expect(status).toBe(201);
    expect(githubCalls).toEqual([]);
    expect(mockAccountFindUnique).not.toHaveBeenCalled();
  });

  it("answers 401 and checks nothing without a session", async () => {
    stub({});
    mockGetAuthSession.mockResolvedValue(null);

    const res = await launch();

    expect(res.status).toBe(401);
    expect(githubCalls).toEqual([]);
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
  });

  it("answers 404 for another user's project and checks nothing", async () => {
    stub({});
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await launch();

    expect(res.status).toBe(404);
    expect(githubCalls).toEqual([]);
    expect(mockProjectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: USER_ID }) })
    );
  });
});
