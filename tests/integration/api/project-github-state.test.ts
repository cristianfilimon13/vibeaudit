import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// GET /api/projects/[id] tells the project page why the project cannot be
// audited: the disconnect reason (a null reason on a disconnected project reads
// as INSTALLATION_REMOVED) and, on a GitHub App project, whether the owner has
// a GitHub account linked. Both come from the database: no GitHub call.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAccountFindUnique = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
    },
    account: {
      findUnique: (...args: unknown[]) => mockAccountFindUnique(...args),
    },
    auditRun: {
      findFirst: async () => null,
      // The baselines of the other branches.
      findMany: async () => [],
    },
    projectPromptConfig: {
      findMany: async () => [],
    },
    apiUsage: {
      aggregate: async () => ({ _sum: { costUsd: 0 } }),
    },
  },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ GITHUB_APP_SLUG: "vibeaudit-test" }),
}));

vi.mock("@/lib/usage/enforce", () => ({
  computeEffectiveCap: () => null,
  estimateJobCost: () => 0,
  getCurrentCycleStart: () => new Date("2026-06-01T00:00:00.000Z"),
}));

vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: vi.fn().mockResolvedValue([]),
  getActiveDomainCount: vi.fn().mockResolvedValue(13),
}));

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn().mockResolvedValue({ engine: "claude_sdk" }),
}));

// No GitHub call may happen on this read. Every GitHub path records the call
// and throws: the user client, the installation client, and a raw fetch to a
// GitHub host (Octokit sends through `fetch` too). The record catches a call
// that the route would swallow in a try/catch: afterEach asserts it is empty.
const githubCalls = vi.hoisted(() => [] as string[]);
const refuseGithub = vi.hoisted(() => (path: string): never => {
  githubCalls.push(path);
  throw new Error(`GET /api/projects/[id] must not call GitHub (${path})`);
});

vi.mock("@/lib/github/client", () => ({
  GITHUB_USER_AGENT: "vibeaudit",
  createUserOctokit: () => refuseGithub("createUserOctokit"),
  verifyConnection: async () => refuseGithub("verifyConnection"),
}));

vi.mock("@/lib/github/app-client", () => ({
  getAppOctokit: () => refuseGithub("getAppOctokit"),
  getInstallationToken: async () => refuseGithub("getInstallationToken"),
  getInstallationOctokit: async () => refuseGithub("getInstallationOctokit"),
  withInstallationAuth: async () => refuseGithub("withInstallationAuth"),
  invalidateInstallationToken: async () => refuseGithub("invalidateInstallationToken"),
}));

const GITHUB_HOST = /(^|\.)(github\.com|githubusercontent\.com)$/;

function refuseNetwork(input: string | URL | Request): never {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (GITHUB_HOST.test(url.hostname)) refuseGithub(`fetch ${url.hostname}`);
  throw new Error(`GET /api/projects/[id] must not call the network (${url.href})`);
}

import { GET } from "@/app/api/projects/[id]/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://example.test/api/projects/p1", { method: "GET" });

function githubAppProject(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    userId: "user-1",
    repoType: "github_app",
    repoPath: "https://github.com/acme/widgets",
    branch: "main",
    installationId: "inst-1",
    githubRepoId: BigInt(1001),
    disconnectedAt: null,
    disconnectReason: null,
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
    auditRuns: [],
    _count: { auditRuns: 0 },
    ...overrides,
  };
}

const LINKED_ACCOUNT = {
  access_token: "v2:encrypted",
  refresh_token: "v2:encrypted-refresh",
  expires_at: null,
};

type Body = { disconnectReason?: unknown; githubAccountLinked?: unknown };

async function getProject(): Promise<{ status: number; body: Body }> {
  const res = await GET(makeReq(), makeCtx("p1"));
  return { status: res.status, body: (await res.json()) as Body };
}

describe("GET /api/projects/[id] — GitHub state for the project page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    githubCalls.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => refuseNetwork(input)));
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "USER", isSuperAdmin: false },
    });
    mockAccountFindUnique.mockResolvedValue(LINKED_ACCOUNT);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    expect(githubCalls).toEqual([]);
  });

  it("reads a disconnected project with no stored reason as INSTALLATION_REMOVED", async () => {
    mockProjectFindFirst.mockResolvedValue(
      githubAppProject({
        disconnectedAt: new Date("2026-11-01T00:00:00.000Z"),
        disconnectReason: null,
      })
    );

    const { status, body } = await getProject();

    expect(status).toBe(200);
    expect(body.disconnectReason).toBe("INSTALLATION_REMOVED");
  });

  it("returns the stored reason of a disconnected project", async () => {
    mockProjectFindFirst.mockResolvedValue(
      githubAppProject({
        disconnectedAt: new Date("2026-11-01T00:00:00.000Z"),
        disconnectReason: "INSTALLATION_NOT_OWNED",
      })
    );

    const { body } = await getProject();

    expect(body.disconnectReason).toBe("INSTALLATION_NOT_OWNED");
  });

  it("returns no reason for a connected project", async () => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject());

    const { body } = await getProject();

    expect(body.disconnectReason).toBeNull();
  });

  it("returns githubAccountLinked: false when the owner has no GitHub account", async () => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject());
    mockAccountFindUnique.mockResolvedValue(null);

    const { status, body } = await getProject();

    expect(status).toBe(200);
    expect(body.githubAccountLinked).toBe(false);
    // The owner's account, read from the database.
    expect(mockAccountFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_provider: { userId: "user-1", provider: "github" } },
      })
    );
  });

  it("returns githubAccountLinked: true when the owner has a GitHub account", async () => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject());

    const { body } = await getProject();

    expect(body.githubAccountLinked).toBe(true);
  });

  // An expired sign-in is still a linked account: the launch refusal asks for
  // a reconnect, the page shows no "connect your account" banner.
  it("returns githubAccountLinked: true when the GitHub sign-in needs a reconnect", async () => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject());
    mockAccountFindUnique.mockResolvedValue({
      access_token: null,
      refresh_token: null,
      expires_at: null,
    });

    const { body } = await getProject();

    expect(body.githubAccountLinked).toBe(true);
  });

  it("returns githubAccountLinked: null for a filesystem project and reads no account", async () => {
    mockProjectFindFirst.mockResolvedValue(
      githubAppProject({
        repoType: "filesystem",
        repoPath: "/srv/projects/widgets",
        installationId: null,
        githubRepoId: null,
      })
    );
    mockAccountFindUnique.mockResolvedValue(null);

    const { status, body } = await getProject();

    expect(status).toBe(200);
    expect(body.githubAccountLinked).toBeNull();
    expect(body.disconnectReason).toBeNull();
    expect(mockAccountFindUnique).not.toHaveBeenCalled();
  });

  it("returns githubAccountLinked: null for a token project", async () => {
    mockProjectFindFirst.mockResolvedValue(
      githubAppProject({ repoType: "github_pat", installationId: null })
    );
    mockAccountFindUnique.mockResolvedValue(null);

    const { body } = await getProject();

    expect(body.githubAccountLinked).toBeNull();
    expect(mockAccountFindUnique).not.toHaveBeenCalled();
  });
});
