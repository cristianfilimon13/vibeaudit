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
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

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
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
    },
    apiUsage: {
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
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
import { getActiveDomains } from "@/lib/audit/active-domains";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://example.test/api/projects/p1", {
    method: "GET",
    headers: { host: "localhost" },
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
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
    auditRuns: [],
    _count: { auditRuns: 1 },
  });
  mockAuditRunFindFirst.mockResolvedValue({
    id: "run-1",
    overallCleanupEffort: "M",
    results: [
      {
        id: "res-1",
        score: 80,
        grade: "E",
        scoreRefined: null,
        gradeRefined: "E",
        cleanupEffort: "M",
        summary: null,
        auditPrompt: { domain: "SECURITY" },
        _count: { findings: 3 },
      },
    ],
  });
  mockPromptConfigFindMany.mockResolvedValue([]);
  mockFindingGroupBy.mockResolvedValue([]);
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: 0 } });
});

const securityScore = (body: { latestScores: Array<{ domain: string; grade: string | null; score: number | null }> }) =>
  body.latestScores.find((s) => s.domain === "SECURITY")!;

describe("GET /api/projects/[id] — live grade", () => {
  it("derives the SECURITY domain + overall badge from the active set", async () => {
    mockFindingGroupBy.mockResolvedValue([
      { auditResultId: "res-1", severity: "CRITICAL", reviewedSeverity: null, _count: { _all: 1 } },
    ]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    const security = securityScore(body);
    expect(security.grade).toBe("E");
    expect(security.score).toBe(40); // gradeToScore("E")
    expect(body.liveGrade.grade).toBe("E");
    expect(body.liveGrade.allClear).toBe(false);
  });

  it("drops the domain + overall to a clean A when everything is fixed", async () => {
    mockFindingGroupBy.mockResolvedValue([]); // all verified FIXED → no active findings

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(securityScore(body).grade).toBe("A");
    expect(body.liveGrade.grade).toBe("A");
    expect(body.liveGrade.allClear).toBe(true);
  });

  it("counts every finding of a run with more than 5,000 of them", async () => {
    mockFindingGroupBy.mockResolvedValue([
      { auditResultId: "res-1", severity: "LOW", reviewedSeverity: null, _count: { _all: 6000 } },
      { auditResultId: "res-1", severity: "HIGH", reviewedSeverity: "MEDIUM", _count: { _all: 2 } },
    ]);

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(securityScore(body)).toMatchObject({
      findingsCount: 6002,
      severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 2, LOW: 6000, INFO: 0 },
    });
  });

  it("queries only the grade-bearing set (visible + OPEN/RESOLVED)", async () => {
    await GET(makeReq(), makeCtx("p1"));

    expect(mockFindingGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          visibleInReport: true,
          status: { in: ["OPEN", "RESOLVED"] },
        }),
      })
    );
  });
});

// The page says how much of the run was audited, so the user knows why a partial
// run gives the project no grade.
describe("GET /api/projects/[id] — coverage of the latest completed run", () => {
  type LatestScore = {
    domain: string;
    outcome: string | null;
    grade: string | null;
    score: number | null;
    cleanupEffort: string | null;
    findingsCount: number;
  };

  // The stored numbers look like a finished audit: none of them may come back.
  function result(domain: string, overrides: Record<string, unknown> = {}) {
    return {
      id: `res-${domain}`,
      grade: "A",
      gradeRefined: "A",
      findingsCompleteAt: new Date("2026-06-02T10:00:00.000Z"),
      createdAt: new Date("2026-06-02T10:00:00.000Z"),
      summary: null,
      auditPrompt: { domain },
      ...overrides,
    };
  }

  function serveLatestRun(phasePlan: string[][], results: ReturnType<typeof result>[]) {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1",
      overallGrade: "A",
      overallGradeRefined: "A",
      overallCleanupEffort: "M",
      phasePlan,
      results,
    });
  }

  async function load() {
    const res = await GET(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(200);
    return res.json();
  }

  const scoreOf = (body: { latestScores: LatestScore[] }, domain: string) =>
    body.latestScores.filter((entry) => entry.domain === domain);

  it("a missing domain: no grade, the coverage, and a row for the domain", async () => {
    serveLatestRun([["SECURITY"], ["DEVOPS"]], [result("SECURITY")]);

    const body = await load();

    expect(body.coverage).toEqual({
      basis: "plan",
      planned: 2,
      evaluated: 1,
      notEvaluated: [{ domain: "DEVOPS", outcome: "MISSING" }],
      complete: false,
    });
    expect(body.liveGrade).toMatchObject({
      grade: null,
      score: null,
      cleanupEffort: null,
      allClear: false,
    });
    // The stored effort of the run is "M".
    expect(body.overallCleanupEffort).toBeNull();
    expect(scoreOf(body, "SECURITY")).toEqual([
      expect.objectContaining({ outcome: "EVALUATED", grade: "A", score: 95, cleanupEffort: "XS" }),
    ]);
    expect(scoreOf(body, "DEVOPS")).toEqual([
      expect.objectContaining({
        outcome: "MISSING",
        grade: null,
        score: null,
        cleanupEffort: null,
        findingsCount: 0,
      }),
    ]);
  });

  it("a failed domain: outcome FAILED and no grade, also with a stored refined grade", async () => {
    serveLatestRun(
      [["SECURITY", "DEVOPS"]],
      [
        result("SECURITY"),
        // The summary of an earlier audit that did finish.
        result("DEVOPS", {
          grade: null, gradeRefined: "A", findingsCompleteAt: null, summary: "The setup is clean.",
        }),
      ]
    );

    const body = await load();

    expect(body.coverage.notEvaluated).toEqual([{ domain: "DEVOPS", outcome: "FAILED" }]);
    expect(body.liveGrade.grade).toBeNull();
    expect(scoreOf(body, "DEVOPS")).toEqual([
      expect.objectContaining({
        outcome: "FAILED", grade: null, score: null, cleanupEffort: null, summary: null,
      }),
    ]);
  });

  it("an active domain that was not in the run has outcome null, and no domain shows twice", async () => {
    vi.mocked(getActiveDomains).mockResolvedValueOnce(["SECURITY", "DEVOPS", "TESTING"]);
    serveLatestRun([["SECURITY"], ["DEVOPS"]], [result("SECURITY")]);

    const body = await load();

    expect(
      body.latestScores.map((entry: LatestScore) => [entry.domain, entry.outcome])
    ).toEqual([
      ["SECURITY", "EVALUATED"],
      ["DEVOPS", "MISSING"],
      ["TESTING", null],
    ]);
    // TESTING was never planned: it does not make the run partial.
    expect(body.coverage.planned).toBe(2);
  });

  it("a complete run keeps its grade, score and effort", async () => {
    serveLatestRun([["SECURITY"], ["DEVOPS"]], [result("SECURITY"), result("DEVOPS")]);

    const body = await load();

    expect(body.coverage).toMatchObject({ planned: 2, evaluated: 2, complete: true });
    expect(body.liveGrade).toMatchObject({ grade: "A", score: 95, allClear: true });
    expect(body.overallCleanupEffort).toBe("XS");
  });

  it("without a completed run on the main branch the coverage is null", async () => {
    vi.mocked(getActiveDomains).mockResolvedValueOnce(["SECURITY"]);
    mockAuditRunFindFirst.mockResolvedValue(null);

    const body = await load();

    expect(body).toHaveProperty("coverage", null);
    expect(body.liveGrade).toBeNull();
    expect(scoreOf(body, "SECURITY")).toEqual([
      expect.objectContaining({ outcome: null, grade: null, score: null }),
    ]);
  });
});
