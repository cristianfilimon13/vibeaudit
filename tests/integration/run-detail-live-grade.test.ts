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

const completedAt = new Date("2026-12-01T10:00:00.000Z");

// A result whose audit finished. The runner stores no raw grade today.
const evaluatedResult = (id: string, domain: AuditDomain, overrides: Record<string, unknown> = {}) => ({
  id,
  durationMs: 100,
  grade: null,
  gradeRefined: "A",
  findingsCompleteAt: completedAt,
  createdAt: completedAt,
  markdownRaw: "# Report",
  auditPrompt: { domain, name: domain },
  ...overrides,
});

const failedResult = (id: string, domain: AuditDomain, overrides: Record<string, unknown> = {}) =>
  evaluatedResult(id, domain, {
    gradeRefined: null,
    findingsCompleteAt: null,
    markdownRaw: `# ${domain} Audit Failed\n\nError: The audit timed out.`,
    ...overrides,
  });

const baseRun = (overrides: Record<string, unknown>) => ({
  id: "run-1",
  status: "COMPLETED",
  engine: "claude_sdk",
  keySource: "managed",
  estimatedCostUsd: null,
  estimatedCostLowUsd: null,
  estimatedCostHighUsd: null,
  estimatedTokens: null,
  estimateBasis: null,
  overallGrade: "E",
  overallGradeRefined: "E",
  overallCleanupEffort: "M",
  gradingModel: "ceiling_v1",
  project: { id: "proj-1", name: "Project" },
  refinementRun: null,
  results: [evaluatedResult("r1", "SECURITY", { grade: "E", gradeRefined: "E" })],
  staticAnalyzerRuns: [],
  ...overrides,
});

/** The severity counts that Postgres gives for the grade-bearing findings. */
function countGradeBearing(...groups: { severity: string; count?: number; auditResultId?: string }[]) {
  mockFindingGroupBy.mockImplementation(async ({ by }: { by: string[] }) =>
    by.includes("severity")
      ? groups.map(({ count = 1, ...group }) => ({
          auditResultId: "r1",
          reviewedSeverity: null,
          ...group,
          _count: { _all: count },
        }))
      : []
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });
  countGradeBearing();
  mockFindingFindMany.mockResolvedValue([]);
  mockFindingCount.mockResolvedValue(0);
  mockApiUsageGroupBy.mockResolvedValue([]);
  mockAuditPromptFindMany.mockResolvedValue(activePromptRows(16));
});

describe("GET /api/runs/[id] — live grade", () => {
  it("derives liveGrade from the active set and exposes the frozen baselineGrade", async () => {
    mockAuditRunFindFirst.mockResolvedValue(baseRun({}));
    countGradeBearing({ severity: "CRITICAL" });

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.liveGrade.overall.grade).toBe("E");
    expect(body.liveGrade.domains.r1.grade).toBe("E");
    expect(body.baselineGrade).toBe("E");
  });

  it("queries only the grade-bearing set (visible + OPEN/RESOLVED)", async () => {
    mockAuditRunFindFirst.mockResolvedValue(baseRun({}));

    await GET(makeReq(), makeCtx("run-1"));

    expect(mockFindingGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["auditResultId", "severity", "reviewedSeverity"],
        where: {
          auditResultId: { in: ["r1"] },
          deletedAt: null,
          visibleInReport: true,
          // RESOLVED is claimed, not verified, so it still counts.
          status: { in: ["OPEN", "RESOLVED"] },
        },
      })
    );
  });

  it("drops to A / all-clear when everything is fixed, while baselineGrade stays frozen", async () => {
    // Frozen audit verdict was E; all findings since verified to FIXED →
    // the live set is empty, but the frozen baseline is untouched.
    mockAuditRunFindFirst.mockResolvedValue(baseRun({ overallGradeRefined: "E" }));

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(body.liveGrade.overall.grade).toBe("A");
    expect(body.liveGrade.allClear).toBe(true);
    expect(body.baselineGrade).toBe("E");
  });

  it("grades on every finding of a very large run, not on the first rows", async () => {
    mockAuditRunFindFirst.mockResolvedValue(baseRun({}));
    // A capped row query would return LOW findings only.
    mockFindingFindMany.mockResolvedValue(
      Array.from({ length: 5000 }, () => ({
        auditResultId: "r1", severity: "LOW", reviewedSeverity: null, status: "OPEN", visibleInReport: true,
      }))
    );
    countGradeBearing({ severity: "LOW", count: 6000 }, { severity: "CRITICAL" });

    const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

    expect(body.liveGrade.overall).toMatchObject({
      grade: "E", counts: { CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 6000, INFO: 0 },
    });
    expect(body.results[0].severityCounts).toEqual(body.liveGrade.domains.r1.counts);
    expect(body.liveGrade.allClear).toBe(false);
  });
});

describe("GET /api/runs/[id] — a run that did not complete", () => {
  const noOverallGrade = { grade: null, score: null, cleanupEffort: null };
  const plannedRun = (status: string, results: unknown[]) =>
    baseRun({ status, phasePlan: [["SECURITY"], ["TESTING"]], results });

  it("counts a planned domain without a result as pending while the run is active", async () => {
    mockAuditRunFindFirst.mockResolvedValue(
      plannedRun("RUNNING", [evaluatedResult("r1", "SECURITY")])
    );

    const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

    expect(body.coverage).toEqual({
      basis: "plan", planned: 2, evaluated: 1, notEvaluated: [], complete: false,
    });
  });

  it.each(["CANCELED", "FAILED", "REFINING"])(
    "has no overall grade when it is %s, even with every domain audited",
    async (status) => {
      mockAuditRunFindFirst.mockResolvedValue(
        plannedRun(status, [evaluatedResult("r1", "SECURITY"), evaluatedResult("r2", "TESTING")])
      );
      countGradeBearing({ severity: "LOW" });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.liveGrade.overall).toMatchObject({ ...noOverallGrade, counts: { LOW: 1 } });
      expect(body.liveGrade.allClear).toBe(false);
      expect(body.baselineGrade).toBeNull();
      expect(body.overallGrade).toBeNull();
      expect(body.overallGradeRefined).toBeNull();
      expect(body.overallCleanupEffort).toBeNull();
      // The domains that finished keep their own grade.
      expect(body.liveGrade.domains.r1).toMatchObject({ grade: "B" });
      expect(body.coverage).toMatchObject({ evaluated: 2, complete: true });
    }
  );
});

describe("GET /api/runs/[id] — partial run", () => {
  // An older run stored an overall grade that did not cover every domain.
  const partialRun = (results: unknown[]) =>
    baseRun({
      status: "COMPLETED",
      phasePlan: [["SECURITY", "ARCHITECTURE"], ["TESTING"]],
      overallGrade: "A",
      overallGradeRefined: "A",
      overallCleanupEffort: "XS",
      results,
    });

  const noOverallGrade = { grade: null, score: null, cleanupEffort: null };

  it("has no overall grade when one planned domain has no result", async () => {
    mockAuditRunFindFirst.mockResolvedValue(
      partialRun([evaluatedResult("r1", "SECURITY"), evaluatedResult("r2", "ARCHITECTURE")])
    );

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.liveGrade.overall).toMatchObject(noOverallGrade);
    expect(body.liveGrade.allClear).toBe(false);
    expect(body.liveGrade.domains.r1).toMatchObject({ grade: "A", score: 95 });
    expect(body.liveGrade.domains.r2).toMatchObject({ grade: "A", score: 95 });
    expect(body.baselineGrade).toBeNull();
    expect(body.overallGrade).toBeNull();
    expect(body.overallGradeRefined).toBeNull();
    expect(body.overallCleanupEffort).toBeNull();
    expect(body.coverage).toEqual({
      basis: "plan",
      planned: 3,
      evaluated: 2,
      notEvaluated: [{ domain: "TESTING", outcome: "MISSING" }],
      complete: false,
    });
    expect(body.expectedDomainCount).toBe(3);
  });

  it("gives no grade to a failed domain whose only static finding was fixed", async () => {
    // The fixed finding is out of the grade-bearing set, so the domain reads as
    // clean: only the coverage says that nobody audited it.
    mockAuditRunFindFirst.mockResolvedValue(
      partialRun([
        evaluatedResult("r1", "SECURITY"),
        evaluatedResult("r2", "ARCHITECTURE"),
        failedResult("r3", "TESTING", { gradeRefined: "D", scoreRefined: 65, cleanupEffort: "S" }),
      ])
    );

    const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

    expect(body.liveGrade.domains.r3).toMatchObject(noOverallGrade);
    expect(body.liveGrade.overall).toMatchObject(noOverallGrade);
    expect(body.coverage.notEvaluated).toEqual([{ domain: "TESTING", outcome: "FAILED" }]);
  });

  it("control: a run whose every planned domain was audited keeps its grades", async () => {
    mockAuditRunFindFirst.mockResolvedValue(
      partialRun([
        evaluatedResult("r1", "SECURITY"),
        evaluatedResult("r2", "ARCHITECTURE"),
        evaluatedResult("r3", "TESTING"),
      ])
    );

    const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

    expect(body.liveGrade.overall).toMatchObject({ grade: "A", score: 95, cleanupEffort: "XS" });
    expect(body.liveGrade.allClear).toBe(true);
    expect(body.baselineGrade).toBe("A");
    expect(body.overallCleanupEffort).toBe("XS");
  });
});
