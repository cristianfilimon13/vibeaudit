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

const mockProjectFindMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findMany: (...args: unknown[]) => mockProjectFindMany(...args),
      count: async () => 1,
    },
    finding: {
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
    },
  },
}));

import { GET } from "@/app/api/projects/route";
import type { AuditDomain } from "@/generated/prisma";

// GET /api/projects says how much of the latest completed run was audited. A
// partial run gives the project no grade, score or effort, but its counts stay.

const PLAN: AuditDomain[][] = [["SECURITY"], ["DEVOPS"]];
const COMPLETED_AT = new Date("2026-11-20T11:00:00.000Z");

function result(domain: AuditDomain, overrides: Record<string, unknown> = {}) {
  return {
    id: `res-${domain}`,
    grade: null,
    gradeRefined: "A",
    findingsCompleteAt: COMPLETED_AT,
    createdAt: COMPLETED_AT,
    auditPrompt: { domain },
    ...overrides,
  };
}

type CompletedRun = {
  completedAt: Date;
  phasePlan: AuditDomain[][];
  results: ReturnType<typeof result>[];
};

// The route reads the projects first, then the latest completed run of each one.
function serveList(completedRun: CompletedRun | null) {
  mockProjectFindMany
    .mockResolvedValueOnce([
      {
        id: "p1",
        name: "Alpha",
        githubRepoId: null,
        _count: { auditRuns: 1 },
        auditRuns: [
          { id: "run-1", slug: "run-1", status: "COMPLETED", engine: "claude_cli", results: [] },
        ],
      },
    ])
    .mockResolvedValueOnce([
      {
        id: "p1",
        _count: { auditRuns: 1 },
        auditRuns: completedRun ? [completedRun] : [],
      },
    ]);
}

async function loadItem() {
  const res = await GET(new NextRequest("http://localhost/api/projects"));
  expect(res.status).toBe(200);
  return (await res.json()).data[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
  mockFindingGroupBy.mockResolvedValue([
    { auditResultId: "res-SECURITY", severity: "HIGH", reviewedSeverity: null, _count: { _all: 2 } },
  ]);
});

describe("GET /api/projects — coverage", () => {
  it.each([
    { state: "failed", results: [result("SECURITY"), result("DEVOPS", { findingsCompleteAt: null })], outcome: "FAILED" },
    { state: "missing", results: [result("SECURITY")], outcome: "MISSING" },
  ])("a run with a $state domain gives no grade, and says which domain", async ({ results, outcome }) => {
    serveList({ completedAt: COMPLETED_AT, phasePlan: PLAN, results });

    const item = await loadItem();

    expect(item.coverage).toEqual({
      basis: "plan",
      planned: 2,
      evaluated: 1,
      notEvaluated: [{ domain: "DEVOPS", outcome }],
      complete: false,
    });
    expect(item).toMatchObject({ overallGrade: null, overallCleanupEffort: null, score: null });
    expect(item.findingCount).toBe(2);
    expect(item.severityCounts).toMatchObject({ CRITICAL: 0, HIGH: 2 });
    expect(item.lastCompletedAt).toBe(COMPLETED_AT.toISOString());
  });

  it("a complete run keeps its grade, score and effort", async () => {
    serveList({
      completedAt: COMPLETED_AT,
      phasePlan: PLAN,
      results: [result("SECURITY"), result("DEVOPS")],
    });

    const item = await loadItem();

    expect(item.coverage).toMatchObject({ planned: 2, evaluated: 2, complete: true });
    // SECURITY has two HIGH findings (D, 65), DEVOPS none (A, 95).
    expect(item).toMatchObject({ overallGrade: "D", score: 80 });
    expect(item.overallCleanupEffort).not.toBeNull();
  });

  it("a project without a completed run on the main branch has coverage null", async () => {
    serveList(null);

    const item = await loadItem();

    expect(item).toMatchObject({ coverage: null, overallGrade: null, score: null });
    expect(item.hasOnlyOffMainRuns).toBe(true);
  });

  // The three newest runs of a project carry no coverage, so they carry no grade.
  it("does not read the stored grades of the newest runs", async () => {
    serveList(null);

    await loadItem();

    const select = mockProjectFindMany.mock.calls[0][0].include.auditRuns.select;
    expect(select).not.toHaveProperty("overallGrade");
    expect(select).not.toHaveProperty("overallGradeRefined");
    expect(select).not.toHaveProperty("overallCleanupEffort");
  });
});
