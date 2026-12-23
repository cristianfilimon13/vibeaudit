import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AuditDomain } from "@/generated/prisma";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
const mockApiUsageGroupBy = vi.hoisted(() => vi.fn());
const mockAuditPromptFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
    finding: {
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
      findMany: (...args: unknown[]) => mockFindingFindMany(...args),
      count: (...args: unknown[]) => mockFindingCount(...args),
    },
    apiUsage: {
      groupBy: (...args: unknown[]) => mockApiUsageGroupBy(...args),
    },
    auditPrompt: {
      findMany: (...args: unknown[]) => mockAuditPromptFindMany(...args),
    },
  },
}));

import { GET } from "@/app/api/runs/[id]/route";

// Active prompts as the route selects them: `{ domain }`, in audit order.
function activePromptRows(count: number) {
  return Object.values(AuditDomain)
    .slice(0, count)
    .map((domain) => ({ domain }));
}

const makeReq = () => new NextRequest("http://localhost/api/runs/run-1");
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

const baseRun = (overrides: Record<string, unknown>) => ({
  id: "run-1",
  engine: "claude_sdk",
  keySource: "managed",
  estimatedCostUsd: null,
  estimatedCostLowUsd: null,
  estimatedCostHighUsd: null,
  estimatedTokens: null,
  estimateBasis: null,
  project: { id: "proj-1", name: "Project" },
  refinementRun: null,
  results: [],
  staticAnalyzerRuns: [],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });
  // groupBy called 3x (severity, source, hidden) — all empty for these runs.
  mockFindingGroupBy.mockResolvedValue([]);
  mockFindingFindMany.mockResolvedValue([]);
  mockFindingCount.mockResolvedValue(0);
  mockApiUsageGroupBy.mockResolvedValue([]);
  mockAuditPromptFindMany.mockResolvedValue(activePromptRows(16));
});

describe("GET /api/runs/[id] — comparative fields", () => {
  it("returns comparisonSummary + previousRunId for a comparative run", async () => {
    mockAuditRunFindFirst.mockResolvedValue(
      baseRun({
        previousRunId: "run-prev",
        comparisonSummary: { resolvedCount: 4, carriedCount: 8, newCount: 12 },
        reconciledAt: new Date("2026-06-01T00:00:00.000Z"),
      })
    );

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.previousRunId).toBe("run-prev");
    expect(body.comparisonSummary).toEqual({ resolvedCount: 4, carriedCount: 8, newCount: 12 });
  });

  it("returns comparisonSummary: null and previousRunId: null for a non-comparative run", async () => {
    mockAuditRunFindFirst.mockResolvedValue(
      baseRun({ previousRunId: null, comparisonSummary: null, reconciledAt: null })
    );

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.previousRunId).toBeNull();
    expect(body.comparisonSummary).toBeNull();
  });

  it("enforces auth + ownership scoping", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const unauth = await GET(makeReq(), makeCtx("run-1"));
    expect(unauth.status).toBe(401);

    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });
    mockAuditRunFindFirst.mockResolvedValue(null);
    const notMine = await GET(makeReq(), makeCtx("run-1"));
    expect(notMine.status).toBe(404);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "run-1",
          project: { userId: "user-1", deletedAt: null },
          deletedAt: null,
        },
      })
    );
  });
});
