import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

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
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
// derivePhase asks projectNeedsPromptGeneration
// (coverage check) instead of reading Project.promptGenerationStatus.
// Default false — cap-exceeded cases 402 out before reaching derivePhase.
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
  resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
}));

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...a: unknown[]) => mockComputeRunEstimate(...a),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";

const session = { user: { id: "user-1" } };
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
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-1",
    ...data,
  }));
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "filesystem",
    repoPath: "/tmp/repo",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    useByok: false,
  });
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockAuditRunUpdate.mockResolvedValue({});
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_api",
    backend: "claude_api",
    source: "auto",
  });
  mockComputeRunEstimate.mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
});

describe("POST /api/projects/[id]/runs — cap enforcement", () => {
  it("returns 402 when estimated cost would exceed cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.01"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("CAP_EXCEEDED");
    expect(body.details).toMatchObject({
      currentSpend: expect.any(Number),
      effectiveCap: 0.01,
      projectedCost: expect.any(Number),
      projected: expect.any(Number),
      cycleEnd: expect.any(String),
    });
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockCloneQueueAdd).not.toHaveBeenCalled();
  });

  it("returns 402 when existing spend already exceeds cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("10.00"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal("9.99") },
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(402);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it("passes when under cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("100.00"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalled();
    // A filesystem run starts at PREPARING_CLONE (working copy).
    expect(mockCloneQueueAdd).toHaveBeenCalled();
  });

  it("passes when cap is unlimited (null)", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: null,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal("999999") },
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
  });

  it("includes cycleEnd ISO string in 402 payload", async () => {
    const createdAt = new Date("2026-01-01T00:00:00Z");
    mockProjectFindUnique.mockResolvedValue({
      createdAt,
      monthlyUsdCap: new Prisma.Decimal("0.01"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(() => new Date(body.details.cycleEnd).toISOString()).not.toThrow();
  });
});
