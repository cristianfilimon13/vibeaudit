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
const mockApiUsageGroupBy = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    apiUsage: {
      groupBy: (...a: unknown[]) => mockApiUsageGroupBy(...a),
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
    },
  },
}));

const mockGetAuditBackendStatus = vi.fn().mockResolvedValue({
  engine: "claude_api",
  backend: "claude_api",
  source: "database",
  available: true,
  error: null,
});
vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: (...args: unknown[]) => mockGetAuditBackendStatus(...args),
}));

import { GET } from "@/app/api/projects/[id]/usage/route";

const session = { user: { id: "user-1" } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://localhost/api/projects/p1/usage");

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
});

describe("GET /api/projects/[id]/usage", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await GET(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when project not found", async () => {
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await GET(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(404);
  });

  // The card tells a CLI instance that its audits add tokens, not dollars
  // ([Bug] CLI runs fill the API spend ledger).
  it("returns the instance engine", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      monthlyUsdCap: null,
      capAlertThreshold: 80,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageGroupBy.mockResolvedValue([]);
    mockGetAuditBackendStatus.mockResolvedValueOnce({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "database",
      available: true,
      error: null,
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect((await res.json()).engine).toBe("claude_cli");
  });

  it("returns breakdown with 3 kinds summed correctly", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("10.00"),
      capAlertThreshold: 80,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageGroupBy.mockResolvedValue([
      {
        kind: "AUDIT",
        _sum: {
          costUsd: new Prisma.Decimal("2.50"),
          inputTokens: 60_000,
          outputTokens: 6_000,
        },
        _count: { _all: 1 },
      },
      {
        kind: "PROMPT_GENERATION",
        _sum: {
          costUsd: new Prisma.Decimal("0.80"),
          inputTokens: 15_000,
          outputTokens: 2_000,
        },
        _count: { _all: 1 },
      },
      {
        kind: "PROMPT_ADAPTATION",
        _sum: {
          costUsd: new Prisma.Decimal("0.20"),
          inputTokens: 5_000,
          outputTokens: 500,
        },
        _count: { _all: 1 },
      },
    ]);

    const res = await GET(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.currentSpend).toBeCloseTo(3.5, 4);
    expect(body.effectiveCap).toBe(10);
    expect(body.monthlyUsdCap).toBe(10);
    expect(body).not.toHaveProperty("cycleLabel");
    expect(body).not.toHaveProperty("rollingUsdCap");
    expect(body.capAlertThreshold).toBe(80);
    expect(body.percent).toBe(35);
    expect(body.breakdown).toHaveLength(3);

    const audit = body.breakdown.find((b: { kind: string }) => b.kind === "AUDIT");
    expect(audit).toMatchObject({
      kind: "AUDIT",
      cost: 2.5,
      tokens: 66_000,
      callCount: 1,
    });

    const promptGen = body.breakdown.find((b: { kind: string }) => b.kind === "PROMPT_GENERATION");
    expect(promptGen).toMatchObject({
      kind: "PROMPT_GENERATION",
      cost: 0.8,
      tokens: 17_000,
      callCount: 1,
    });

    const promptAdapt = body.breakdown.find((b: { kind: string }) => b.kind === "PROMPT_ADAPTATION");
    expect(promptAdapt).toMatchObject({
      kind: "PROMPT_ADAPTATION",
      cost: 0.2,
      tokens: 5_500,
      callCount: 1,
    });
  });

  it("returns null effectiveCap when monthlyUsdCap is null (unlimited)", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      monthlyUsdCap: null,
      capAlertThreshold: 80,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageGroupBy.mockResolvedValue([]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(body.effectiveCap).toBeNull();
    expect(body.monthlyUsdCap).toBeNull();
    expect(body).not.toHaveProperty("cycleLabel");
    expect(body).not.toHaveProperty("rollingUsdCap");
    expect(body.percent).toBe(0);
  });

  it("reflects active override in effectiveCap", async () => {
    const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1_000);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("10.00"),
      capAlertThreshold: 80,
      capOverrideUsd: new Prisma.Decimal("5.00"),
      capOverrideExpiresAt: future,
    });
    mockApiUsageGroupBy.mockResolvedValue([]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(body.effectiveCap).toBe(15);
    expect(body.monthlyUsdCap).toBe(10);
    expect(body.override).toMatchObject({
      extraUsd: 5,
      expiresAt: expect.any(String),
    });
  });

  it("returns null override when expired", async () => {
    const past = new Date(Date.now() - 10 * 24 * 60 * 60 * 1_000);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("10.00"),
      capAlertThreshold: 80,
      capOverrideUsd: new Prisma.Decimal("5.00"),
      capOverrideExpiresAt: past,
    });
    mockApiUsageGroupBy.mockResolvedValue([]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(body.override).toBeNull();
    expect(body.effectiveCap).toBe(10);
  });

  it("returns empty breakdown when no usage yet", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("10.00"),
      capAlertThreshold: 80,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageGroupBy.mockResolvedValue([]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(body.breakdown).toEqual([]);
    expect(body.currentSpend).toBe(0);
    expect(body.percent).toBe(0);
  });

  it("scopes groupBy to current cycle", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      monthlyUsdCap: null,
      capAlertThreshold: 80,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageGroupBy.mockResolvedValue([]);

    await GET(makeReq(), makeCtx("p1"));

    const call = mockApiUsageGroupBy.mock.calls[0][0];
    expect(call.where.projectId).toBe("p1");
    expect(call.where.createdAt.gte).toBeInstanceOf(Date);
  });

  it("returns the current 30-day cycle bounds anchored to project creation", async () => {
    const DAY_MS = 24 * 60 * 60 * 1_000;
    // 36 days after creation → second 30-day cycle: [created + 30d, created + 60d).
    const createdAt = new Date(Date.now() - 36 * DAY_MS);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt,
      monthlyUsdCap: new Prisma.Decimal("25.50"),
      capAlertThreshold: 80,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageGroupBy.mockResolvedValue([]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(body.monthlyUsdCap).toBe(25.5);
    expect(body.cycleStart).toBe(
      new Date(createdAt.getTime() + 30 * DAY_MS).toISOString()
    );
    expect(body.cycleEnd).toBe(
      new Date(createdAt.getTime() + 60 * DAY_MS).toISOString()
    );
    expect(body).not.toHaveProperty("cycleLabel");
    expect(body).not.toHaveProperty("rollingUsdCap");
  });
});
