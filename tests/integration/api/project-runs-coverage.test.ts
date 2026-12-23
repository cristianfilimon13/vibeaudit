// @vitest-environment node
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

const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: async () => ({ id: "proj-1", userId: "user-1" }),
      findMany: async () => [{ id: "proj-1", name: "Widgets" }],
      count: async () => 1,
    },
    auditRun: {
      findMany: (...args: unknown[]) => mockAuditRunFindMany(...args),
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      count: async () => 1,
      groupBy: async () => [],
    },
    finding: {
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
      findMany: (...args: unknown[]) => mockFindingFindMany(...args),
      count: async () => 0,
    },
    apiUsage: { groupBy: async () => [] },
    auditPrompt: { findMany: async () => [] },
  },
}));

import { GET as getDashboard } from "@/app/api/dashboard/route";
import { GET as listRuns } from "@/app/api/projects/[id]/runs/route";
import { GET as getRun } from "@/app/api/runs/[id]/route";
import type { AuditDomain } from "@/generated/prisma";
import { severityGroups } from "@tests/helpers/severity-groups";

// GET /api/projects/[id]/runs gives each completed run its live grade and says how
// much of it was audited. The stored `overallGrade` column is a leftover: the
// runner stopped writing it, and older runs stored a grade that left domains out.

const PLAN: AuditDomain[][] = [["SECURITY"], ["DEVOPS"]];
const COMPLETED_AT = new Date("2026-11-20T11:00:00.000Z");

const NO_NUMBERS = { overallGrade: null, score: null, findingCount: null, coverage: null };

type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";

interface FindingRow {
  auditResultId: string;
  severity: Severity;
  reviewedSeverity: Severity | null;
  status: string;
  visibleInReport: boolean;
}

// The findings table. The two readers below apply the filter of the query.
let findings: FindingRow[] = [];

function finding(auditResultId: string, severity: Severity, overrides: Partial<FindingRow> = {}) {
  return {
    auditResultId,
    severity,
    reviewedSeverity: null,
    status: "OPEN",
    visibleInReport: true,
    ...overrides,
  };
}

const isGradeBearingRow = (row: FindingRow, statuses: string[]) =>
  row.visibleInReport && statuses.includes(row.status);

function groupFindings({ by, where }: { by: string[]; where: Record<string, unknown> }) {
  // Only the grade-bearing count groups by result and reviewed severity.
  if (!by.includes("reviewedSeverity")) return [];
  const ids = (where.auditResultId as { in: string[] }).in;
  const statuses = (where.status as { in: string[] }).in;
  return severityGroups(
    findings.filter((row) => ids.includes(row.auditResultId) && isGradeBearingRow(row, statuses))
  );
}

function result(id: string, domain: AuditDomain, overrides: Record<string, unknown> = {}) {
  return {
    id,
    grade: null,
    gradeRefined: "A",
    findingsCompleteAt: COMPLETED_AT,
    createdAt: COMPLETED_AT,
    auditPrompt: { domain },
    ...overrides,
  };
}

function run(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    slug: id,
    runNumber: 1,
    status: "COMPLETED",
    engine: "claude_cli",
    engineModel: null,
    overallGrade: null,
    overallGradeRefined: null,
    overallCleanupEffort: null,
    triggeredBy: "manual",
    retryCount: 0,
    errorMessage: null,
    branch: "main",
    headSha: null,
    offMain: false,
    createdAt: COMPLETED_AT,
    startedAt: COMPLETED_AT,
    completedAt: COMPLETED_AT,
    phasePlan: PLAN,
    project: { id: "proj-1", slug: "widgets", name: "Widgets" },
    refinementRun: null,
    results: [result(`${id}-sec`, "SECURITY"), result(`${id}-ops`, "DEVOPS")],
    _count: { results: 2 },
    ...overrides,
  };
}

const COMPLETE_RUN = () => run("run-complete", { overallGradeRefined: "D" });
const PARTIAL_RUN = () =>
  run("run-partial", {
    overallGrade: "A",
    results: [
      result("run-partial-sec", "SECURITY"),
      result("run-partial-ops", "DEVOPS", { gradeRefined: null, findingsCompleteAt: null }),
    ],
  });
const FAILED_RUN = () =>
  run("run-failed", {
    status: "FAILED",
    overallGrade: "B",
    results: [result("run-failed-sec", "SECURITY")],
    _count: { results: 1 },
  });

// A row holds only the columns the query selects.
function serveRuns(rows: ReturnType<typeof run>[]) {
  mockAuditRunFindMany.mockImplementation(async ({ select }: { select: Record<string, unknown> }) =>
    rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key in select)))
  );
}

async function loadList(query = "") {
  const res = await listRuns(
    new NextRequest(`http://localhost/api/projects/proj-1/runs${query}`),
    { params: Promise.resolve({ id: "proj-1" }) }
  );
  expect(res.status).toBe(200);
  return res.json();
}

beforeEach(() => {
  vi.clearAllMocks();
  findings = [];
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
  mockFindingGroupBy.mockImplementation(async (args) => groupFindings(args));
});

describe("GET /api/projects/[id]/runs — coverage", () => {
  it("gives a complete run its live grade, although the old column is empty", async () => {
    findings = [finding("run-complete-sec", "HIGH"), finding("run-complete-sec", "HIGH")];
    serveRuns([COMPLETE_RUN()]);

    const { data } = await loadList();

    // SECURITY has two HIGH findings (D, 65), DEVOPS none (A, 95).
    expect(data[0]).toMatchObject({ overallGrade: "D", score: 80, findingCount: 2 });
    expect(data[0].coverage).toEqual({
      basis: "plan",
      planned: 2,
      evaluated: 2,
      notEvaluated: [],
      complete: true,
    });
  });

  it.each([
    ["failed", "FAILED", PARTIAL_RUN],
    [
      "missing",
      "MISSING",
      () => ({ ...PARTIAL_RUN(), results: [result("run-partial-sec", "SECURITY")] }),
    ],
  ])("gives a run with a %s domain no grade, and says which domain", async (_state, outcome, make) => {
    findings = [finding("run-partial-sec", "MEDIUM")];
    serveRuns([make()]);

    const { data } = await loadList();

    expect(data[0]).toMatchObject({ overallGrade: null, score: null, findingCount: 1 });
    expect(data[0].coverage).toEqual({
      basis: "plan",
      planned: 2,
      evaluated: 1,
      notEvaluated: [{ domain: "DEVOPS", outcome }],
      complete: false,
    });
  });

  it.each(["FAILED", "CANCELED", "RUNNING"])("gives a %s run no numbers at all", async (status) => {
    findings = [finding("run-failed-sec", "HIGH")];
    serveRuns([{ ...FAILED_RUN(), status }]);

    const { data } = await loadList();

    expect(data[0]).toMatchObject({ id: "run-failed", status, ...NO_NUMBERS });
  });

  it("adds four fields to a row, and keeps the plan and the results out of it", async () => {
    serveRuns([COMPLETE_RUN(), PARTIAL_RUN(), FAILED_RUN()]);

    const body = await loadList();

    expect(body).toMatchObject({ nextCursor: null, hasMore: false });
    expect(body.data.map((row: { _count: unknown }) => row._count)).toEqual([
      { results: 2 },
      { results: 2 },
      { results: 1 },
    ]);
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual(
        [
          "_count",
          "branch",
          "completedAt",
          "coverage",
          "createdAt",
          "engine",
          "engineModel",
          "findingCount",
          "headSha",
          "id",
          "offMain",
          "overallGrade",
          "runNumber",
          "score",
          "slug",
          "status",
          "triggeredBy",
        ].sort()
      );
    }
  });

  it("counts the findings of a page with several runs in one read, without report text", async () => {
    // Three rows for a page of two: the third one only says that there is more.
    serveRuns([COMPLETE_RUN(), PARTIAL_RUN(), run("run-next-page")]);

    const { data, hasMore } = await loadList("?limit=2");

    expect(data).toHaveLength(2);
    expect(hasMore).toBe(true);
    expect(mockFindingGroupBy).toHaveBeenCalledTimes(1);
    expect(mockFindingGroupBy.mock.calls[0][0].where.auditResultId).toEqual({
      in: ["run-complete-sec", "run-complete-ops", "run-partial-sec", "run-partial-ops"],
    });
    expect(mockFindingFindMany).not.toHaveBeenCalled();
    expect(mockAuditRunFindMany).toHaveBeenCalledTimes(1);
    const { select } = mockAuditRunFindMany.mock.calls[0][0];
    expect(select.results.where).toEqual({ deletedAt: null });
    expect(JSON.stringify(select)).not.toMatch(/markdown|overallGrade|scoreRefined/);
  });

  it("reads no findings when no run on the page is completed", async () => {
    serveRuns([FAILED_RUN()]);

    await loadList();

    expect(mockFindingGroupBy).not.toHaveBeenCalled();
  });
});

describe("the runs list, the dashboard and the run page show one grade", () => {
  async function loadEverywhere(stored: ReturnType<typeof run>) {
    serveRuns([stored]);
    mockAuditRunFindFirst.mockResolvedValue({
      ...stored,
      keySource: "managed",
      estimatedCostUsd: null,
      estimatedCostLowUsd: null,
      estimatedCostHighUsd: null,
      estimatedTokens: null,
      estimateBasis: null,
      results: stored.results.map((row) => ({ ...row, durationMs: null, markdownRaw: "# Report" })),
      staticAnalyzerRuns: [],
    });
    mockFindingFindMany.mockImplementation(async ({ where }) =>
      findings.filter((row) => isGradeBearingRow(row, where.status.in))
    );

    const page = await getRun(new NextRequest(`http://localhost/api/runs/${stored.id}`), {
      params: Promise.resolve({ id: stored.id }),
    });
    expect(page.status).toBe(200);
    const { liveGrade, coverage } = await page.json();
    const total = (counts: Record<Severity, number>) =>
      Object.values(counts).reduce((sum, count) => sum + count, 0);
    const pick = (row: Record<string, unknown>) => ({
      grade: row.overallGrade,
      score: row.score,
      findingCount: row.findingCount,
      coverage: row.coverage,
    });
    return {
      page: {
        grade: liveGrade.overall.grade,
        score: liveGrade.overall.score,
        findingCount: total(liveGrade.overall.counts),
        coverage,
      },
      list: pick((await loadList()).data[0]),
      dashboard: pick((await (await getDashboard()).json()).recentRuns[0]),
    };
  }

  it("before and after a finding is marked FIXED", async () => {
    // The stored grade is the one from the end of the audit. It never moves.
    findings = [finding("run-complete-sec", "HIGH"), finding("run-complete-ops", "LOW")];

    const before = await loadEverywhere(COMPLETE_RUN());
    expect(before.page).toMatchObject({ grade: "D", findingCount: 2 });
    expect(before.list).toEqual(before.page);
    expect(before.dashboard).toEqual(before.page);

    findings[0].status = "FIXED";

    const after = await loadEverywhere(COMPLETE_RUN());
    expect(after.page).toMatchObject({ grade: "B", findingCount: 1 });
    expect(after.list).toEqual(after.page);
    expect(after.dashboard).toEqual(after.page);
  });

  it("and none for a partial run, also when its last finding is marked FIXED", async () => {
    findings = [finding("run-partial-sec", "HIGH", { status: "FIXED" })];

    const { page, list, dashboard } = await loadEverywhere(PARTIAL_RUN());

    expect(page).toMatchObject({ grade: null, score: null, findingCount: 0 });
    expect(list).toEqual(page);
    expect(dashboard).toEqual(page);
  });
});
