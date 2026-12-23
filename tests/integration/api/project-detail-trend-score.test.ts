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

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockPromptConfigFindMany = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockAuditResultFindMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      // The baselines of the other branches.
      findMany: async () => [],
    },
    projectPromptConfig: {
      findMany: (...args: unknown[]) => mockPromptConfigFindMany(...args),
    },
    finding: {
      findMany: (...args: unknown[]) => mockFindingFindMany(...args),
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
    },
    apiUsage: {
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
    },
    auditResult: {
      findMany: (...args: unknown[]) => mockAuditResultFindMany(...args),
    },
  },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ GITHUB_APP_SLUG: null }),
}));

vi.mock("@/lib/usage/enforce", () => ({
  computeEffectiveCap: () => null,
  estimateJobCost: () => 0,
  getCurrentCycleStart: () => new Date("2026-06-01T00:00:00.000Z"),
}));

// latestScores/missingDomains are data-driven off the active
// AuditPrompt set (not Object.values(AuditDomain)) — these tests only assert
// on the SECURITY entry that comes from the run's own results, so an empty
// active set keeps the "missing domain" filler rows out of the way.
vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: vi.fn().mockResolvedValue([]),
  getActiveDomainCount: vi.fn().mockResolvedValue(16),
}));

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn().mockResolvedValue({ engine: "claude_sdk" }),
}));

// A GitHub App project: GET reads whether its owner has a GitHub account
// linked. These tests are not about that state.
vi.mock("@/lib/github/user-token", () => ({
  getGithubAccountState: vi.fn().mockResolvedValue("linked"),
}));

import { GET } from "@/app/api/projects/[id]/route";
import { AuditDomain } from "@/generated/prisma";
import { COVERAGE_RESULT_SELECT } from "@/lib/audit/run-coverage";

// Score evolution plots `trendScore` per run: the run's live score, the mean of
// its live domain scores, the formula of the hero's `liveGrade.score`. It reads
// the grade-bearing findings, never the stored grade columns: the current
// runner writes `AuditResult.grade: null` and the legacy `overallGrade: null`,
// and `overallGradeRefined` can hold a refined grade after a FAILED refinement.
// The stored columns only say whether the audit of a domain finished.

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://example.test/api/projects/p1", {
    method: "GET",
    headers: { host: "localhost" },
  });

// A run as the current runner leaves it: no legacy raw grade.
function run(id: string, status: string, refinementStatus: string | null = "COMPLETED") {
  return {
    id,
    slug: `${id}-slug`,
    runNumber: 1,
    status,
    engine: "claude_cli",
    engineModel: null,
    overallGrade: null,
    overallGradeRefined: "D",
    overallCleanupEffort: "M",
    phasePlan: null as AuditDomain[][] | null,
    refinementRun: refinementStatus ? { status: refinementStatus } : null,
    createdAt: new Date("2026-11-20T10:00:00.000Z"),
    completedAt: status === "COMPLETED" ? new Date("2026-11-20T11:00:00.000Z") : null,
  };
}

function serveProject(auditRuns: ReturnType<typeof run>[]) {
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    userId: "user-1",
    repoType: "github_app",
    repoPath: "https://github.com/acme/widgets",
    branch: "main",
    githubRepoId: null,
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
    auditRuns,
    _count: { auditRuns: auditRuns.length },
  });
}

// Finished live domains as the current runner writes them: `grade: null`, the
// grade in `gradeRefined`, and the completion mark. The stored grade is E, so a
// score that read it would not match the findings.
function results(runId: string, count: number) {
  return Object.values(AuditDomain).slice(0, count).map((domain, index) => ({
    id: `${runId}-res-${index + 1}`,
    auditRunId: runId,
    grade: null,
    gradeRefined: "E",
    findingsCompleteAt: new Date("2026-11-20T10:30:00.000Z"),
    createdAt: new Date("2026-11-20T10:30:00.000Z"),
    auditPrompt: { domain },
  }));
}

function trendScores(body: { auditRuns: Array<{ id: string; trendScore: number | null }> }) {
  return Object.fromEntries(body.auditRuns.map((r) => [r.id, r.trendScore]));
}

function trendPartials(body: { auditRuns: Array<{ id: string; partial: boolean }> }) {
  return Object.fromEntries(body.auditRuns.map((r) => [r.id, r.partial]));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockPromptConfigFindMany.mockResolvedValue([]);
  mockFindingFindMany.mockResolvedValue([]);
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: 0 } });
  mockAuditResultFindMany.mockResolvedValue([]);
  mockFindingGroupBy.mockResolvedValue([]);
});

describe("GET /api/projects/[id] — score evolution trend score", () => {
  it("scores a run the way the hero does: the mean of its live domain scores", async () => {
    serveProject([run("run-1", "COMPLETED")]);
    mockAuditResultFindMany.mockResolvedValue(results("run-1", 16));
    // Fifteen clean domains (A, 95) and one with a HIGH finding (D, 65).
    mockFindingGroupBy.mockResolvedValue([
      { auditResultId: "run-1-res-16", severity: "HIGH", reviewedSeverity: null, _count: { _all: 1 } },
    ]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(trendScores(body)).toEqual({ "run-1": 93 });
  });

  it("scores a run whose refinement FAILED from its findings, not its null grades", async () => {
    serveProject([run("run-failed", "COMPLETED", "FAILED")]);
    mockAuditResultFindMany.mockResolvedValue(results("run-failed", 2));
    mockFindingGroupBy.mockResolvedValue([
      { auditResultId: "run-failed-res-1", severity: "MEDIUM", reviewedSeverity: null, _count: { _all: 2 } },
    ]);

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    // (75 + 95) / 2
    expect(trendScores(body)).toEqual({ "run-failed": 85 });
  });

  it("keeps the stored plan out of the response", async () => {
    serveProject([{ ...run("run-1", "COMPLETED"), phasePlan: [["SECURITY"]] }]);

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(mockProjectFindFirst.mock.calls[0][0].include.auditRuns.select.phasePlan).toBe(true);
    expect(body.auditRuns).toHaveLength(1);
    expect(body.auditRuns[0]).not.toHaveProperty("phasePlan");
  });

  it("queries the live results of the completed runs only", async () => {
    serveProject([run("run-done", "COMPLETED"), run("run-active", "RUNNING", null)]);
    mockAuditResultFindMany.mockResolvedValue(results("run-done", 1));

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(mockAuditResultFindMany).toHaveBeenCalledWith({
      where: { auditRunId: { in: ["run-done"] }, deletedAt: null },
      select: { ...COVERAGE_RESULT_SELECT, auditRunId: true },
    });
    expect(trendScores(body)).toEqual({ "run-done": 95, "run-active": null });
  });

  // The trend follows the main branch, like the headline grade.
  it("skips a completed run on another branch", async () => {
    serveProject([
      { ...run("run-feature", "COMPLETED"), offMain: true },
      { ...run("run-main", "COMPLETED"), offMain: false },
    ]);
    mockAuditResultFindMany.mockResolvedValue(results("run-main", 1));

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(mockAuditResultFindMany).toHaveBeenCalledWith({
      where: { auditRunId: { in: ["run-main"] }, deletedAt: null },
      select: { ...COVERAGE_RESULT_SELECT, auditRunId: true },
    });
    expect(trendScores(body)).toEqual({ "run-feature": null, "run-main": 95 });
  });

  it("skips both queries when the project has no completed run", async () => {
    serveProject([run("run-active", "RUNNING", null)]);

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(mockAuditResultFindMany).not.toHaveBeenCalled();
    expect(mockFindingGroupBy).not.toHaveBeenCalled();
    expect(trendScores(body)).toEqual({ "run-active": null });
  });
});

// A run that left domains out has no overall score. The point is marked, so the
// page can tell a gap in the trend from a run the trend does not count.
describe("GET /api/projects/[id] — a partial run in the trend", () => {
  const TWO_DOMAINS: AuditDomain[][] = [["SECURITY"], ["PERFORMANCE"]];

  function planned(id: string, extra: Record<string, unknown> = {}) {
    return { ...run(id, "COMPLETED"), phasePlan: TWO_DOMAINS, ...extra };
  }

  function resultOf(
    runId: string,
    domain: AuditDomain,
    overrides: { gradeRefined?: string | null; findingsCompleteAt?: Date | null } = {}
  ) {
    return { ...results(runId, 1)[0], id: `${runId}-${domain}`, auditPrompt: { domain }, ...overrides };
  }

  it("has no score when a planned domain is missing", async () => {
    serveProject([planned("run-3"), planned("run-2"), planned("run-1")]);
    mockAuditResultFindMany.mockResolvedValue([
      resultOf("run-3", "SECURITY"),
      resultOf("run-3", "PERFORMANCE"),
      resultOf("run-2", "SECURITY"),
      resultOf("run-1", "SECURITY"),
      resultOf("run-1", "PERFORMANCE"),
    ]);

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(trendScores(body)).toEqual({ "run-3": 95, "run-2": null, "run-1": 95 });
    expect(trendPartials(body)).toEqual({ "run-3": false, "run-2": true, "run-1": false });
  });

  it("has no score when a domain failed, although a refined grade is stored", async () => {
    serveProject([planned("run-1")]);
    mockAuditResultFindMany.mockResolvedValue([
      resultOf("run-1", "SECURITY"),
      resultOf("run-1", "PERFORMANCE", { gradeRefined: "A", findingsCompleteAt: null }),
    ]);

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(trendScores(body)).toEqual({ "run-1": null });
    expect(trendPartials(body)).toEqual({ "run-1": true });
  });

  it("does not mark a run that is not in the trend: active, or off the main branch", async () => {
    serveProject([
      run("run-active", "RUNNING", null),
      planned("run-feature", { offMain: true }),
      planned("run-main"),
    ]);
    mockAuditResultFindMany.mockResolvedValue([
      resultOf("run-main", "SECURITY"),
      resultOf("run-main", "PERFORMANCE"),
    ]);

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(trendPartials(body)).toEqual({
      "run-active": false,
      "run-feature": false,
      "run-main": false,
    });
  });

  // A stored grade next to a null score would bring back the grade of a partial run.
  it("does not read the stored grades of the runs", async () => {
    serveProject([planned("run-1")]);

    await GET(makeReq(), makeCtx("p1"));

    const select = mockProjectFindFirst.mock.calls[0][0].include.auditRuns.select;
    expect(select).not.toHaveProperty("overallGrade");
    expect(select).not.toHaveProperty("overallGradeRefined");
    expect(select).not.toHaveProperty("overallCleanupEffort");
  });
});
