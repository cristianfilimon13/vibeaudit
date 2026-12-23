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

const acquireProject = vi.hoisted(() => vi.fn());
const releaseProject = vi.fn();
vi.mock("@/lib/queue/project-lock", () => ({ acquireProjectLock: acquireProject }));
beforeEach(() => {
  acquireProject.mockImplementation(async () => ({
    held: true,
    db: (await import("@/lib/prisma")).prisma,
    signal: new AbortController().signal,
    release: releaseProject,
  }));
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockLockOwner = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockComputeRunEstimate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // allocateRunNumber issues an atomic UPDATE … RETURNING via $queryRaw.
    $queryRaw: async () => [{ runNumber: 1 }],
    $transaction: (write: (tx: unknown) => unknown) => write({
      $queryRaw: mockLockOwner,
      auditRun: { create: mockAuditRunCreate },
    }),
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      findUnique: (...args: unknown[]) => mockProjectFindUnique(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      findMany: (...args: unknown[]) => mockAuditRunFindMany(...args),
      create: (...args: unknown[]) => mockAuditRunCreate(...args),
      update: (...args: unknown[]) => mockAuditRunUpdate(...args),
    },
    apiUsage: {
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
    },
  },
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockCloneQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockGraphIndexQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockPromptGenQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockHasAnthropicApiKey = vi.hoisted(() => vi.fn());
// derivePhase asks projectNeedsPromptGeneration
// (coverage check) instead of reading Project.promptGenerationStatus.
// Default false — this file's project mocks are always "COMPLETED"/fully
// ready, so no test here exercises the PREPARING_PROMPTS branch.
const mockProjectNeedsPromptGeneration = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: (...a: unknown[]) =>
    mockProjectNeedsPromptGeneration(...a),
}));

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
  hasAnthropicApiKey: (...args: unknown[]) => mockHasAnthropicApiKey(...args),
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

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...args: unknown[]) => mockComputeRunEstimate(...args),
}));

// The launch checks the reservation before preflight and again under the project lock.
const mockReadAuditOneLock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ status: "idle" })
);
vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: (...args: unknown[]) => mockReadAuditOneLock(...args),
  readAuditOneLock: (...args: unknown[]) => mockReadAuditOneLock(...args),
}));

// The launch gate is real; only the GitHub access check is mocked. Default: the
// access is confirmed, as for every filesystem project.
const mockCheckProjectGithubAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-access")>();
  return {
    ...original,
    checkProjectGithubAccess: (...a: unknown[]) => mockCheckProjectGithubAccess(...a),
  };
});

// Rollback path reuses transitionRun(run.id, "FAILED", …). Mock it so we can
// assert the rollback without a real DB.
const mockTransitionRun = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock("@/lib/audit/run-transitions", () => ({
  transitionRun: (...args: unknown[]) => mockTransitionRun(...args),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";

const session = { user: { id: "user-1", role: "USER" } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object) =>
  new NextRequest("http://localhost/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockLockOwner.mockResolvedValue([{ id: "p1" }]);
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "filesystem",
    repoPath: "/tmp/repo",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    useByok: false,
  });
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockAuditRunFindFirst.mockResolvedValue(null);
  // No same-day runs → the run slug is the bare UTC date.
  mockAuditRunFindMany.mockResolvedValue([]);
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-1",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockQueueAdd.mockResolvedValue({});
  mockCloneQueueAdd.mockResolvedValue({});
  mockGraphIndexQueueAdd.mockResolvedValue({});
  mockPromptGenQueueAdd.mockResolvedValue({});
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "auto",
  });
  mockHasAnthropicApiKey.mockResolvedValue(true);
  mockComputeRunEstimate.mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
  mockReadAuditOneLock.mockResolvedValue({ status: "idle" });
  mockTransitionRun.mockResolvedValue(true);
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
  mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
});

describe("POST /api/projects/[id]/runs — persisted run estimate", () => {
  it("persists first-run model estimates on created AuditRun rows", async () => {
    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    // The estimate prices the engine the run stores: the deploy's engine here.
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_cli",
      model: undefined,
      comparative: false,
      prevOpenFindingCount: 0,
    });
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          estimatedCostUsd: 2,
          estimatedCostLowUsd: 1,
          estimatedCostHighUsd: 3,
          estimatedTokens: 858_000,
          estimateBasis: "model",
        }),
      })
    );
  });

  it("persists run-2+ history estimates on created AuditRun rows", async () => {
    mockComputeRunEstimate.mockResolvedValue({
      usdLow: 1.5,
      usdHigh: 2.5,
      usdEstimate: 2,
      estimatedTokens: 700_000,
      basis: "history",
      isFirstRun: false,
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          estimatedCostUsd: 2,
          estimatedCostLowUsd: 1.5,
          estimatedCostHighUsd: 2.5,
          estimatedTokens: 700_000,
          estimateBasis: "history",
        }),
      })
    );
  });

  it("ignores forged client estimate values and uses the server-computed estimate", async () => {
    const res = await POST(
      makeReq({
        estimate: {
          usdLow: 0,
          usdHigh: 0,
          usdEstimate: 0,
          estimatedTokens: 1,
          basis: "history",
        },
      }),
      makeCtx("p1")
    );

    expect(res.status).toBe(201);
    const createData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(createData.estimatedCostUsd).toBe(2);
    expect(createData.estimatedCostLowUsd).toBe(1);
    expect(createData.estimatedCostHighUsd).toBe(3);
    expect(createData.estimatedTokens).toBe(858_000);
    expect(createData.estimateBasis).toBe("model");
  });

  it("persists null dollar estimate fields for codex_cli runs", async () => {
    mockResolveAuditBackend.mockResolvedValueOnce({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "request",
    });

    const res = await POST(makeReq({ engine: "codex_cli" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    const createData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(createData.engine).toBe("codex_cli");
    expect(createData.estimatedCostUsd).toBeNull();
    expect(createData.estimatedCostLowUsd).toBeNull();
    expect(createData.estimatedCostHighUsd).toBeNull();
    expect(createData.estimatedTokens).toBe(858_000);
    expect(createData.estimateBasis).toBe("model");
  });
});

// Only a super-admin picks the OpenRouter model. A user who is not one gets
// the client's default model: the run stores no model.
describe("POST /api/projects/[id]/runs — the model of a user who is not a super-admin", () => {
  it("stores no engineModel and estimates without it when the deploy runs openrouter", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });

    const res = await POST(makeReq({ engineModel: "x-ai/grok-4.6" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith(undefined, {
      allowMissingApiKey: false,
    });
    const createData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(createData.engine).toBe("openrouter");
    expect(createData.engineModel).toBeNull();
    expect(mockComputeRunEstimate).toHaveBeenCalledExactlyOnceWith("p1", {
      engine: "openrouter",
      model: undefined,
      comparative: false,
      prevOpenFindingCount: 0,
    });
  });
});

describe("POST /api/projects/[id]/runs — launch failures", () => {
  it("keeps queue details out of the failed run", async () => {
    mockCloneQueueAdd.mockRejectedValueOnce(new Error("redis down /srv/queue sk-test1234567890abcdef"));

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(500);
    expect(mockTransitionRun).toHaveBeenCalledWith(
      "run-1",
      "FAILED",
      { worker: "RunsRoute" },
      expect.objectContaining({
        errorMessage: "Audit launch failed. The details are in the server log (run run-1).",
      })
    );
  });
});

describe("POST /api/projects/[id]/runs — admission", () => {
  it("refuses a busy checkout before creating the run", async () => {
    acquireProject.mockResolvedValueOnce({ held: false, release: releaseProject });
    const res = await POST(makeReq({}), makeCtx("p1"));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
  });

  it("refuses a re-audit that won the slot during preflight, without a failed row", async () => {
    mockReadAuditOneLock.mockResolvedValueOnce({ status: "idle" })
      .mockResolvedValueOnce({ status: "auditing", domain: "SECURITY", elapsed: 1 });
    const res = await POST(makeReq({}), makeCtx("p1"));
    expect(res.status).toBe(409);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockTransitionRun).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  it("returns 404 if project deletion wins after preflight, before insertion", async () => {
    mockLockOwner.mockResolvedValueOnce([]);
    const res = await POST(makeReq({}), makeCtx("p1"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Project not found" });
    expect(mockLockOwner).toHaveBeenCalledWith(expect.any(Array), "p1", "user-1");
    expect(mockLockOwner.mock.calls[0][0].join("?")).toMatch(/"deletedAt" IS NULL\s+FOR UPDATE/);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  it("creates under the lock and releases it before enqueue", async () => {
    const res = await POST(makeReq({}), makeCtx("p1"));
    expect(res.status).toBe(201);
    expect(acquireProject).toHaveBeenCalledBefore(mockLockOwner);
    expect(mockLockOwner).toHaveBeenCalledBefore(mockAuditRunCreate);
    expect(mockAuditRunCreate).toHaveBeenCalledBefore(releaseProject);
    expect(releaseProject).toHaveBeenCalledBefore(mockCloneQueueAdd);
  });

  it("does not launch when the strict reservation check fails", async () => {
    mockReadAuditOneLock.mockResolvedValueOnce({ status: "idle" })
      .mockRejectedValueOnce(new Error("Redis unavailable"));
    const res = await POST(makeReq({}), makeCtx("p1"));
    expect(res.status).toBe(500);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
    expect(releaseProject).toHaveBeenCalledOnce();
  });
});

describe("POST /api/projects/[id]/runs — run slug", () => {
  it("assigns a frozen UTC date slug to a manual run", async () => {
    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    const createData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(createData.slug).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("appends _2 for a second run on the same UTC day", async () => {
    const today = new Date().toISOString().slice(0, 10);
    mockAuditRunFindMany.mockResolvedValueOnce([{ slug: today }]);

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    const createData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(createData.slug).toBe(`${today}_2`);
  });
});

describe("POST /api/projects/[id]/runs — GitHub access", () => {
  const githubAppProject = {
    id: "p1",
    repoType: "github_app",
    repoPath: "https://github.com/acme/app",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    useByok: false,
    disconnectedAt: null,
  };

  it.each([
    [
      "github_access_lost",
      { code: "github_access_lost", status: 409 },
      409,
      { error: "github_access_lost" },
    ],
    [
      "source_disconnected",
      { code: "source_disconnected", status: 409, reason: "REPO_REMOVED" },
      409,
      { error: "source_disconnected", reason: "REPO_REMOVED" },
    ],
    [
      "github_unavailable",
      { code: "github_unavailable", status: 503 },
      503,
      { error: "github_unavailable" },
    ],
  ])("refuses a %s project and creates no run", async (_code, failure, status, body) => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject);
    mockCheckProjectGithubAccess.mockResolvedValue({ ok: false, failure });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("p1");
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
  });

  it("creates the run once the access is confirmed", async () => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject);

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("p1");
    expect(mockAuditRunCreate).toHaveBeenCalledTimes(1);
  });

  // A disconnected project: the body carries the stored reason, like audit-one
  // and generate-one. A disconnect written without a reason (a process from
  // before the column) reads as INSTALLATION_REMOVED.
  it.each([
    ["INSTALLATION_REMOVED", "INSTALLATION_REMOVED"],
    ["REPO_REMOVED", "REPO_REMOVED"],
    ["INSTALLATION_NOT_OWNED", "INSTALLATION_NOT_OWNED"],
    [null, "INSTALLATION_REMOVED"],
  ])(
    "refuses a project disconnected with reason %s and sends reason %s",
    async (storedReason, sentReason) => {
      mockProjectFindFirst.mockResolvedValue({
        ...githubAppProject,
        disconnectedAt: new Date("2026-11-01T00:00:00.000Z"),
        disconnectReason: storedReason,
      });

      const res = await POST(makeReq({}), makeCtx("p1"));

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "source_disconnected", reason: sentReason });
      expect(mockAuditRunCreate).not.toHaveBeenCalled();
      expect(mockQueueAdd).not.toHaveBeenCalled();
      expect(mockCloneQueueAdd).not.toHaveBeenCalled();
    }
  );
});
