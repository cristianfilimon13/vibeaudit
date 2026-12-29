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

const readSetting = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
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
    appSetting: { findUnique: readSetting },
    // allocateRunNumber issues an atomic UPDATE … RETURNING via $queryRaw.
    $queryRaw: async () => [{ runNumber: 1 }],
    $transaction(write: (tx: unknown) => unknown) { return write(this); },
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      findUnique: (...args: unknown[]) => mockProjectFindUnique(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      findMany: async () => [],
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

vi.mock("@/lib/audit/anthropic-key", () => ({
  hasAnthropicApiKey: (...args: unknown[]) => mockHasAnthropicApiKey(...args),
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
    QUEUE_SIGNING_SECRET: "test-signing-secret-for-engine-select-tests-x",
  }),
}));

vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object, host = "localhost") =>
  new NextRequest("http://example.test/api/projects/p1/runs", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host,
    },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "filesystem",
    repoPath: "/Users/me/repo",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
  });
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-1",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_sdk",
    backend: "claude_sdk",
    source: "default",
  });
  mockHasAnthropicApiKey.mockResolvedValue(true);
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
  mockComputeRunEstimate.mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
});

describe("engine selection privilege", () => {
  it("does not let a non-super-admin pick the engine — defers to the configured backend", async () => {
    // The codex_cli override is dropped (non-super-admins can't select); the
    // route defers to the configured global via resolveAuditBackend(undefined)
    // rather than hard-pinning the managed API engine.
    const res = await POST(makeReq({ engine: "codex_cli" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, {
      allowMissingApiKey: false,
    });
  });

  it("non-super-admin runs on the configured CLI backend, not the managed API", async () => {
    // Regression: a CLI-configured deployment must keep non-super-admin audits
    // on CLI (subscription) instead of forcing the credit-billed managed API.
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "environment",
    });

    const res = await POST(makeReq({ engine: "codex_cli" }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, {
      allowMissingApiKey: false,
    });
    const createArg = mockAuditRunCreate.mock.calls[0][0] as {
      data: { engine?: string };
    };
    expect(createArg.data.engine).toBe("claude_cli");
  });

  it("saves each current CLI model at launch and ignores per-request model overrides", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "admin-1", isSuperAdmin: true } });
    mockResolveAuditBackend.mockResolvedValue({ engine: "codex_cli" });
    for (const value of ["first", "second"]) {
      readSetting.mockResolvedValueOnce({ value });
      const res = await POST(makeReq({ engine: "codex_cli", engineModel: "spoofed" }), makeCtx("p1"));
      expect(res.status).toBe(201);
    }
    expect(mockAuditRunCreate.mock.calls.map(([input]) => input.data.engineModel)).toEqual(["first", "second"]);
  });

  it("still lets super-admins select an engine", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: true },
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "request",
    });

    const res = await POST(
      makeReq({ engine: "codex_cli" }, "app.example.test"),
      makeCtx("p1")
    );

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith("codex_cli", {
      allowMissingApiKey: false,
    });
  });
});

describe("model selection privilege", () => {
  const superAdmin = {
    user: { id: "admin-1", role: "ADMIN", isSuperAdmin: true },
  };
  // A curated model that is not the first entry: the client's default.
  const pickedModel = "x-ai/grok-4.6";

  beforeEach(() => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });
  });

  it("lets a super-admin pick the OpenRouter model", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);

    const res = await POST(
      makeReq({ engine: "openrouter", engineModel: pickedModel }),
      makeCtx("p1")
    );

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith("openrouter", {
      allowMissingApiKey: false,
    });
    expect(mockAuditRunCreate.mock.calls[0][0].data).toMatchObject({
      engine: "openrouter",
      engineModel: pickedModel,
    });
    expect(mockComputeRunEstimate).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ engine: "openrouter", model: pickedModel })
    );
  });

  it("lets a super-admin pick the model of the deploy's openrouter engine", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);

    const res = await POST(
      makeReq({ engineModel: pickedModel }),
      makeCtx("p1")
    );

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate.mock.calls[0][0].data.engineModel).toBe(
      pickedModel
    );
  });

  it("refuses a super-admin's model that is not curated, on the deploy's openrouter engine", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);

    const res = await POST(
      makeReq({ engineModel: "acme/not-curated" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "OpenRouter requires a valid curated model."
    );
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it("ignores the model of a user who is not a super-admin", async () => {
    const res = await POST(
      makeReq({ engine: "openrouter", engineModel: pickedModel }),
      makeCtx("p1")
    );

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, {
      allowMissingApiKey: false,
    });
    expect(mockAuditRunCreate.mock.calls[0][0].data).toMatchObject({
      engine: "openrouter",
      engineModel: null,
    });
    expect(mockComputeRunEstimate.mock.calls[0][1].model).toBeUndefined();
  });
});
