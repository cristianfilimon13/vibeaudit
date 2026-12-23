import { describe, it, expect, vi, beforeEach } from "vitest";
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

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
// The enqueue-failure rollback flips the run FAILED via transitionRun,
// which uses a conditional updateMany (+ findUnique on a 0-row rejection).
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
// derivePhase asks projectNeedsPromptGeneration
// (coverage check) instead of reading Project.promptGenerationStatus.
// Default false — this file's project mocks are always "COMPLETED"/fully
// ready.
const mockProjectNeedsPromptGeneration = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: (...a: unknown[]) =>
    mockProjectNeedsPromptGeneration(...a),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // allocateRunNumber issues an atomic UPDATE … RETURNING via $queryRaw.
    $queryRaw: async () => [{ runNumber: 1 }],
    $transaction(write: (tx: unknown) => unknown) { return write(this); },
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      findMany: async () => [],
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
    },
    apiUsage: {
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
    },
  },
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockCloneQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockGraphIndexQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockPromptGenQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockCheckByokKeyPreflight = vi.hoisted(() => vi.fn());
const mockComputeRunEstimate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: mockQueueAdd }),
}));

vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockCloneQueueAdd }),
}));

vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: mockGraphIndexQueueAdd }),
}));

vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: mockPromptGenQueueAdd }),
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

vi.mock("@/lib/audit/anthropic-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/anthropic-key")>()),
  checkByokKeyPreflight: (...args: unknown[]) => mockCheckByokKeyPreflight(...args),
}));

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...args: unknown[]) => mockComputeRunEstimate(...args),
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

// The launch checks a named branch on GitHub before it creates the run.
vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: async () => ({ kind: "pat", token: "ghp_test" }),
}));
// The GitHub access check is not under test here: it confirms every project.
vi.mock("@/lib/github/repo-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-access")>()),
  checkProjectGithubAccess: async () => ({ ok: true }),
}));
vi.mock("@/lib/github/repo-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-manager")>()),
  listRemoteBranches: async () => ["main", "feature/x"],
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";

const session = { user: { id: "user-1", role: "USER" } };
const adminSession = { user: { id: "user-1", role: "ADMIN", isSuperAdmin: true } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object) =>
  new NextRequest("http://localhost/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-1",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
  // Default: unlimited cap (assertWithinCap passes)
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "auto",
  });
  mockCheckByokKeyPreflight.mockResolvedValue({ ok: true });
  mockComputeRunEstimate.mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
});

describe("POST /api/projects/[id]/runs — branch override", () => {
  it("persists branch for github_pat project", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      branch: "main",
      repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    const res = await POST(
      makeReq({ branch: "feature/x" }),
      makeCtx("p1")
    );
    expect(res.status).toBe(201);
    const createCall = mockAuditRunCreate.mock.calls[0][0];
    expect(createCall.data.branch).toBe("feature/x");
    expect(createCall.data.engine).toBe("claude_cli");
  });

  it("persists branch for github_app project", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_app",
      branch: "main",
      repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    const res = await POST(
      makeReq({ branch: "feature/x" }),
      makeCtx("p1")
    );
    expect(res.status).toBe(201);
    const createCall = mockAuditRunCreate.mock.calls[0][0];
    expect(createCall.data.branch).toBe("feature/x");
    expect(createCall.data.engine).toBe("claude_cli");
  });

  it("stores null branch when none provided", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    const res = await POST(makeReq({}), makeCtx("p1"));
    expect(res.status).toBe(201);
    const createCall = mockAuditRunCreate.mock.calls[0][0];
    expect(createCall.data.branch).toBeNull();
  });

  it("rejects branch with invalid characters", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    const res = await POST(
      makeReq({ branch: "feature; rm -rf" }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it.each(["-x", "/x", "a/../b"])(
    "rejects hardened-invalid branch override %s",
    async (branch) => {
      mockProjectFindFirst.mockResolvedValue({
        id: "p1",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
      });

      const res = await POST(makeReq({ branch }), makeCtx("p1"));

      expect(res.status).toBe(400);
      expect(mockAuditRunCreate).not.toHaveBeenCalled();
    }
  );

  it("enqueues audit job on success", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    await POST(makeReq({}), makeCtx("p1"));
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "audit-run-1",
      expect.objectContaining({
        auditRunId: "run-1",
        __sig: expect.any(String),
      }),
      { jobId: "run-1" }
    );
  });

  it("persists the selected run engine", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });

    const res = await POST(makeReq({ engine: "codex_cli" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith("codex_cli", {
      allowMissingApiKey: false,
    });
    expect(mockAuditRunCreate.mock.calls[0][0].data.engine).toBe("codex_cli");
  });

  it("defers normal users to the configured backend when no run engine is provided", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, {
      allowMissingApiKey: false,
    });
    expect(mockAuditRunCreate.mock.calls[0][0].data.engine).toBe("claude_cli");
  });

  it("rejects invalid engine values", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });

    const res = await POST(makeReq({ engine: "unknown_cli" }), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
  });

  // The body carries the stored reason. A disconnect written without one (a
  // process from before the column) reads as INSTALLATION_REMOVED.
  it.each([
    ["INSTALLATION_REMOVED", "INSTALLATION_REMOVED"],
    ["REPO_REMOVED", "REPO_REMOVED"],
    ["INSTALLATION_NOT_OWNED", "INSTALLATION_NOT_OWNED"],
    [null, "INSTALLATION_REMOVED"],
  ])(
    "refuses to start runs for a project disconnected with reason %s, and sends reason %s",
    async (storedReason, sentReason) => {
      mockProjectFindFirst.mockResolvedValue({
        id: "p1",
        repoType: "github_app",
        repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
        disconnectedAt: new Date("2026-05-24T00:00:00.000Z"),
        disconnectReason: storedReason,
      });

      const res = await POST(makeReq({}), makeCtx("p1"));
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body).toEqual({ error: "source_disconnected", reason: sentReason });
      expect(mockAuditRunCreate).not.toHaveBeenCalled();
      expect(mockQueueAdd).not.toHaveBeenCalled();
    }
  );

  // Removed: the SourceDisconnectedError-from-enqueue path was unreachable —
  // BullMQ's Queue.add() never throws that error; only workers do via
  // getCredentialForProject. The generic-error test below covers any
  // post-create enqueue failure uniformly.

  it("marks the run FAILED and surfaces 500 when the queue throws a generic error", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    mockQueueAdd.mockRejectedValueOnce(new Error("redis down"));

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(500);
    expect(mockAuditRunCreate).toHaveBeenCalled();
    // The rollback goes through transitionRun → conditional updateMany.
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({
          status: "FAILED",
          errorMessage: "Audit launch failed. The details are in the server log (run run-1).",
        }),
      })
    );
  });

  it("ignores engine overrides from non-super-admin users, deferring to the configured backend", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });

    const res = await POST(makeReq({ engine: "codex_cli" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, {
      allowMissingApiKey: false,
    });
    expect(mockAuditRunCreate).toHaveBeenCalled();
    // A filesystem run starts at PREPARING_CLONE (working copy).
    expect(mockCloneQueueAdd).toHaveBeenCalled();
  });

  it("skips project cap checks for CLI engines", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });

    const res = await POST(makeReq({ engine: "codex_cli" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockProjectFindUnique).not.toHaveBeenCalled();
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
  });

  it("runs project cap checks for Claude API engine", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_api",
      backend: "claude_api",
      source: "database",
    });

    const res = await POST(makeReq({ engine: "claude_api" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockProjectFindUnique).toHaveBeenCalled();
    expect(mockApiUsageAggregate).toHaveBeenCalled();
  });

  it("runs project cap checks for Claude SDK engine", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });

    const res = await POST(makeReq({ engine: "claude_sdk" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockProjectFindUnique).toHaveBeenCalled();
    expect(mockApiUsageAggregate).toHaveBeenCalled();
  });

  it("skips project cap checks for BYOK Claude API runs", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
      useByok: true,
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_api",
      backend: "claude_api",
      source: "database",
    });

    const res = await POST(makeReq({ engine: "claude_api" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockCheckByokKeyPreflight).toHaveBeenCalledWith("user-1");
    expect(mockProjectFindUnique).not.toHaveBeenCalled();
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
    expect(mockAuditRunCreate.mock.calls[0][0].data.keySource).toBe("byok");
  });

  it("requires an Anthropic key when BYOK is enabled", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
      useByok: true,
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_api",
      backend: "claude_api",
      source: "database",
    });
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "missing" });

    const res = await POST(makeReq({ engine: "claude_api" }), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
  });

  it("returns 400 when selected engine configuration is invalid", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/Users/me/repo", repoStatus: "READY", promptGenerationStatus: "COMPLETED",
    });
    mockResolveAuditBackend.mockRejectedValue(
      new Error("Claude API engine selected but ANTHROPIC_API_KEY is missing.")
    );

    const res = await POST(makeReq({ engine: "claude_api" }), makeCtx("p1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("ANTHROPIC_API_KEY is missing");
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
  });
});
