import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectCreate = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockGithubInstallationFindFirst = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      findMany: async () => [],
      create: (...args: unknown[]) => mockProjectCreate(...args),
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
    auditRun: {
      findMany: async () => [],
      create: (...args: unknown[]) => mockAuditRunCreate(...args),
      update: (...args: unknown[]) => mockAuditRunUpdate(...args),
    },
    githubInstallation: {
      findFirst: (...args: unknown[]) => mockGithubInstallationFindFirst(...args),
    },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

const mockCloneAdd = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockCloneAdd }),
}));

const mockGraphIndexAdd = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: mockGraphIndexAdd }),
}));

const mockPromptGenAdd = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: mockPromptGenAdd }),
}));

const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

// The auto-start cap pre-flight sources its domain count from
// getActiveDomainCount() rather than the fixed DEFAULT_AUDIT_DOMAIN_COUNT; the
// mocked prisma client here has no auditPrompt model to answer a real count().
vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: vi.fn().mockResolvedValue([]),
  getActiveDomainCount: vi.fn().mockResolvedValue(16),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_AUTO_START_ENABLED: true,
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    DEFAULT_PROJECT_CAP_USD: 10,
    // Required by estimateRunOverheadCost in the auto-start cap pre-flight.
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

vi.mock("@/lib/audit/anthropic-key", () => ({
  hasAnthropicApiKey: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), apiCall: vi.fn() },
}));

// The access check asks GitHub; here it is mocked. The error response stays real.
const mockCheckCandidateGithubAccess = vi.hoisted(() => vi.fn());
const mockCheckProjectGithubAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-access")>();
  return {
    ...original,
    checkCandidateGithubAccess: (...args: unknown[]) =>
      mockCheckCandidateGithubAccess(...args),
    checkProjectGithubAccess: (...args: unknown[]) =>
      mockCheckProjectGithubAccess(...args),
  };
});

// The create limit has its own test (projects-create-rate-limit.test.ts). The
// real limiter would count these requests in whatever Redis REDIS_URL names.
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
}));

import { POST } from "@/app/api/projects/route";

function req(body: unknown) {
  return new NextRequest("http://localhost/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const validBody = {
  name: "App project",
  repoPath: "https://github.com/acme/app",
  repoType: "github_app",
  installationId: "inst-1",
  branch: "main",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: "user-1" } });
  mockProjectFindFirst.mockResolvedValue(null);
  mockGithubInstallationFindFirst.mockResolvedValue({
    id: "inst-1",
    suspendedAt: null,
    repositories: [
      {
        id: "1001",
        nameWithOwner: "acme/app",
        defaultBranch: "main",
        private: true,
      },
    ],
  });
  mockCheckCandidateGithubAccess.mockResolvedValue({ ok: true, repoId: 1001n });
  mockProjectCreate.mockResolvedValue({
    id: "project-1",
    ...validBody,
    installationId: "inst-1",
    githubRepoId: 1001n,
  });
  mockAuditRunCreate.mockResolvedValue({ id: "run-app-1" });
  mockAuditRunUpdate.mockResolvedValue({});
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_sdk",
    backend: "claude_sdk",
    source: "environment",
  });
  mockTransaction.mockImplementation(async (fn: unknown) => {
    if (typeof fn === "function") {
      return fn({
        project: { create: mockProjectCreate, findMany: async () => [] },
        auditRun: {
          create: mockAuditRunCreate,
          update: mockAuditRunUpdate,
          findMany: async () => [],
        },
        // allocateRunNumber (auto-start) runs an atomic UPDATE via $queryRaw.
        $queryRaw: async () => [{ runNumber: 1 }],
      });
    }
    return fn;
  });
  mockCloneAdd.mockResolvedValue({});
});

describe("POST /api/projects github_app", () => {
  it("creates an App-backed project and captures installation plus repo id", async () => {
    const res = await POST(req(validBody));

    expect(res.status).toBe(201);
    expect(mockGithubInstallationFindFirst).toHaveBeenCalledWith({
      where: { id: "inst-1", userId: "user-1", deletedAt: null },
      select: { id: true, suspendedAt: true },
    });
    expect(mockCheckCandidateGithubAccess).toHaveBeenCalledWith({
      userId: "user-1",
      installationDbId: "inst-1",
      repoPath: "https://github.com/acme/app",
      expectedRepoId: undefined,
    });
    expect(mockProjectCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoType: "github_app",
          installationId: "inst-1",
          githubRepoId: 1001n,
          repoStatus: "PENDING",
        }),
      })
    );
    expect(mockCloneAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({
        projectId: "project-1",
        auditRunId: "run-app-1",
        __sig: expect.any(String),
      })
    );
  });

  it("returns 403 when the installation is not owned by the user", async () => {
    mockGithubInstallationFindFirst.mockResolvedValueOnce(null);

    const res = await POST(req(validBody));

    expect(res.status).toBe(403);
    expect(mockCheckCandidateGithubAccess).not.toHaveBeenCalled();
  });

  it("returns installation_suspended without asking GitHub", async () => {
    mockGithubInstallationFindFirst.mockResolvedValueOnce({
      id: "inst-1",
      suspendedAt: new Date("2026-12-01T00:00:00Z"),
      repositories: [],
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "installation_suspended" });
    expect(mockCheckCandidateGithubAccess).not.toHaveBeenCalled();
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("stores the repository id GitHub gives, not the cached one", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({ ok: true, repoId: 5555n });

    const res = await POST(req(validBody));

    expect(res.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ githubRepoId: 5555n }),
      })
    );
  });

  it("creates a project for a repository missing from the installation cache", async () => {
    mockGithubInstallationFindFirst.mockResolvedValueOnce({
      id: "inst-1",
      suspendedAt: null,
      repositories: [],
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          installationId: "inst-1",
          githubRepoId: 1001n,
        }),
      })
    );
  });

  it("passes the githubRepoId of the body to the check", async () => {
    const res = await POST(req({ ...validBody, githubRepoId: "1001" }));

    expect(res.status).toBe(201);
    expect(mockCheckCandidateGithubAccess).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRepoId: 1001n })
    );
  });

  it("returns repo_not_in_installation when the user cannot read a cached repository", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_access_lost", status: 409 },
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "repo_not_in_installation" });
    expect(mockProjectCreate).not.toHaveBeenCalled();
    expect(mockCloneAdd).not.toHaveBeenCalled();
  });

  it("returns repo_not_in_installation when GitHub has another id at the path", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_repo_changed", status: 409 },
    });

    const res = await POST(req({ ...validBody, githubRepoId: "1001" }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "repo_not_in_installation" });
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("answers 409 github_not_linked when the user has no linked GitHub account", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_not_linked", status: 409 },
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "github_not_linked" });
    expect(mockProjectCreate).not.toHaveBeenCalled();
    expect(mockCloneAdd).not.toHaveBeenCalled();
  });

  it("answers 503 github_unavailable when GitHub cannot answer", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_unavailable", status: 503 },
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("answers 500 and creates nothing when the check fails outside GitHub", async () => {
    mockCheckCandidateGithubAccess.mockRejectedValueOnce(new Error("connection reset"));

    const res = await POST(req(validBody));

    expect(res.status).toBe(500);
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("starts the first audit without a second access check", async () => {
    const res = await POST(req(validBody));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledTimes(1);
    expect(mockCloneAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({ projectId: "project-1", auditRunId: "run-app-1" })
    );
    expect(mockCheckCandidateGithubAccess).toHaveBeenCalledTimes(1);
    expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
  });

  it("rejects legacy github repoType through Zod", async () => {
    const res = await POST(
      req({
        ...validBody,
        repoType: "github",
      })
    );

    expect(res.status).toBe(400);
  });
});
