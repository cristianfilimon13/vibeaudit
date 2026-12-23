import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockProjectCount = vi.hoisted(() => vi.fn());
const mockProjectFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunCount = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunGroupBy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      count: (...args: unknown[]) => mockProjectCount(...args),
      findMany: (...args: unknown[]) => mockProjectFindMany(...args),
    },
    auditRun: {
      count: (...args: unknown[]) => mockAuditRunCount(...args),
      findMany: (...args: unknown[]) => mockAuditRunFindMany(...args),
      groupBy: (...args: unknown[]) => mockAuditRunGroupBy(...args),
    },
    finding: {
      count: (...args: unknown[]) => mockFindingCount(...args),
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
    },
  },
}));

import { GET } from "@/app/api/dashboard/route";
import { COVERAGE_RESULT_SELECT } from "@/lib/audit/run-coverage";

describe("GET /api/dashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockProjectCount.mockResolvedValue(2);
    mockProjectFindMany.mockResolvedValue([{ id: "project-1", name: "Project" }]);
    mockAuditRunCount.mockResolvedValue(5);
    mockFindingCount.mockResolvedValue(7);
    mockFindingGroupBy.mockResolvedValue([]);
    mockAuditRunGroupBy.mockResolvedValue([
      { status: "COMPLETED", _count: { _all: 3 } },
    ]);
    mockAuditRunFindMany.mockImplementation((args: { select?: Record<string, unknown> }) => {
      // The dashboard endpoint issues multiple findMany calls (recent + per-project
      // counters). Return the recent-runs shape for the one that selects retryCount.
      if (args?.select && "retryCount" in args.select) {
        return Promise.resolve([
          {
            id: "run-1",
            status: "RUNNING",
            retryCount: 2,
            completedAt: null,
            createdAt: new Date("2026-05-22T00:00:00.000Z"),
            startedAt: null,
            errorMessage: null,
            project: { id: "project-1", name: "Project" },
            phasePlan: null,
            results: [],
          },
        ]);
      }
      return Promise.resolve([]);
    });
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET();

    expect(res.status).toBe(401);
    expect(mockAuditRunFindMany).not.toHaveBeenCalled();
  });

  it("gives each recent run the code it audited", async () => {
    const source = { branch: "fix/auth", headSha: "0123456789abcdef", offMain: true };
    mockAuditRunFindMany.mockImplementation(async (args: { select?: Record<string, unknown> }) =>
      args.select && "retryCount" in args.select
        ? [
            {
              id: "run-1",
              status: "COMPLETED",
              retryCount: 0,
              ...source,
              completedAt: new Date("2026-12-01T00:00:00.000Z"),
              createdAt: new Date("2026-12-01T00:00:00.000Z"),
              startedAt: null,
              errorMessage: null,
              project: { id: "project-1", name: "Project" },
              phasePlan: null,
              results: [],
            },
          ]
        : []
    );

    const body = await (await GET()).json();

    expect(body.recentRuns[0]).toMatchObject(source);
  });

  it("scopes dashboard stats and recent runs to the authenticated user", async () => {
    const res = await GET();

    expect(res.status).toBe(200);
    expect(mockProjectCount).toHaveBeenCalledWith({
      where: { userId: "user-1", deletedAt: null },
    });
    expect(mockAuditRunCount).toHaveBeenCalledWith({
      where: {
        project: { userId: "user-1" },
        deletedAt: null,
      },
    });
    // Recent runs query is scoped to user + deletedAt, and reads the live results
    // the grade is computed from.
    expect(mockAuditRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { project: { userId: "user-1" }, deletedAt: null },
        select: expect.objectContaining({
          phasePlan: true,
          results: { where: { deletedAt: null }, select: COVERAGE_RESULT_SELECT },
        }),
      })
    );
  });

  it("includes retryCount in recentRuns", async () => {
    const res = await GET();
    const body = await res.json();

    expect(mockAuditRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ retryCount: true }),
      })
    );
    expect(body.recentRuns[0]).toMatchObject({
      id: "run-1",
      status: "RUNNING",
      retryCount: 2,
    });
  });

  it("reads persisted runNumber and derives a fallback for pre-backfill (null) rows — no second findMany", async () => {
    const baseRun = {
      status: "COMPLETED",
      retryCount: 0,
      completedAt: null,
      startedAt: null,
      errorMessage: null,
      project: { id: "project-1", slug: "p1", name: "Project" },
      phasePlan: null,
      results: [],
    };
    mockAuditRunFindMany.mockImplementation((args: { select?: Record<string, unknown> }) => {
      if (args?.select && "retryCount" in args.select) {
        // recentRuns: createdAt DESC. run-a has a persisted number; run-b is pre-backfill (null).
        return Promise.resolve([
          { ...baseRun, id: "run-a", runNumber: 5, createdAt: new Date("2026-06-02T00:00:00.000Z") },
          { ...baseRun, id: "run-b", runNumber: null, createdAt: new Date("2026-06-01T00:00:00.000Z") },
        ]);
      }
      // Transitional fallback: full project history (createdAt ASC) for the NULL project.
      if (args?.select && "projectId" in args.select) {
        return Promise.resolve([
          { id: "run-z", projectId: "project-1" },
          { id: "run-b", projectId: "project-1" },
        ]);
      }
      return Promise.resolve([]);
    });

    const res = await GET();
    const body = await res.json();

    const byId = Object.fromEntries(body.recentRuns.map((r: { id: string; runNumber: number }) => [r.id, r.runNumber]));
    expect(byId["run-a"]).toBe(5); // persisted value used verbatim
    expect(byId["run-b"]).toBe(2); // null → TRUE per-project ordinal from full history (2nd run)

    // The history query is scoped to the NULL project only (transitional fallback).
    const historyCall = mockAuditRunFindMany.mock.calls.find(
      ([a]) => a?.select && "projectId" in a.select
    );
    expect(historyCall?.[0].where.projectId.in).toEqual(["project-1"]);
  });

  it("issues NO history query when every recent run already has a persisted runNumber", async () => {
    mockAuditRunFindMany.mockImplementation((args: { select?: Record<string, unknown> }) => {
      if (args?.select && "retryCount" in args.select) {
        return Promise.resolve([
          {
            id: "run-a",
            runNumber: 7,
            status: "COMPLETED",
            retryCount: 0,
            completedAt: null,
            startedAt: null,
            errorMessage: null,
            createdAt: new Date("2026-06-02T00:00:00.000Z"),
            project: { id: "project-1", slug: "p1", name: "Project" },
            phasePlan: null,
            results: [],
          },
        ]);
      }
      return Promise.resolve([]);
    });

    const res = await GET();
    const body = await res.json();

    expect(body.recentRuns[0].runNumber).toBe(7);
    // Post-backfill (no NULL rows) → no second findMany selecting projectId.
    const issuedHistoryQuery = mockAuditRunFindMany.mock.calls.some(
      ([a]) => a?.select && "projectId" in a.select
    );
    expect(issuedHistoryQuery).toBe(false);
  });

  // The numbers of a run come from its findings now, not from the grade and the
  // scores stored at the end of the audit.
  describe("live grade of the recent runs", () => {
    const completedAt = new Date("2026-11-20T11:00:00.000Z");

    // Stored numbers that the live ones must never fall back to.
    const result = (id: string, domain: string, overrides: Record<string, unknown> = {}) => ({
      id,
      grade: null,
      gradeRefined: "A",
      score: 12,
      scoreRefined: 34,
      findingsCompleteAt: completedAt,
      createdAt: completedAt,
      auditPrompt: { domain },
      ...overrides,
    });
    const recentRun = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      slug: id,
      runNumber: 1,
      status: "COMPLETED",
      retryCount: 0,
      overallGrade: "E",
      overallGradeRefined: "E",
      overallCleanupEffort: "XL",
      branch: "main",
      headSha: null,
      offMain: false,
      completedAt,
      createdAt: completedAt,
      startedAt: completedAt,
      errorMessage: null,
      project: { id: "project-1", slug: "p1", name: "Project" },
      refinementRun: { status: "COMPLETED" },
      phasePlan: [["SECURITY"], ["DEVOPS"]],
      results: [result(`${id}-sec`, "SECURITY"), result(`${id}-ops`, "DEVOPS")],
      ...overrides,
    });

    function serve(
      runs: ReturnType<typeof recentRun>[],
      findings: Record<string, Record<string, number>> = {}
    ) {
      mockAuditRunFindMany.mockImplementation(
        async ({ select }: { select: Record<string, unknown> }) =>
          "retryCount" in select ? runs : []
      );
      mockFindingGroupBy.mockImplementation(async ({ by }: { by: string[] }) =>
        by.includes("reviewedSeverity")
          ? Object.entries(findings).flatMap(([auditResultId, counts]) =>
              Object.entries(counts).map(([severity, count]) => ({
                auditResultId,
                severity,
                reviewedSeverity: null,
                _count: { _all: count },
              }))
            )
          : []
      );
    }

    const load = async () => {
      const res = await GET();
      expect(res.status).toBe(200);
      return (await res.json()).recentRuns;
    };

    it("comes from the grade-bearing findings, not from the stored columns", async () => {
      serve([recentRun("run-1")], { "run-1-sec": { HIGH: 2 } });

      const [row] = await load();

      // SECURITY has two HIGH findings (D, 65), DEVOPS none (A, 95).
      expect(row).toMatchObject({
        overallGrade: "D",
        score: 80,
        findingCount: 2,
        severityCounts: { CRITICAL: 0, HIGH: 2, MEDIUM: 0, LOW: 0, INFO: 0 },
        coverage: { planned: 2, evaluated: 2, notEvaluated: [], complete: true },
      });
      expect(row.overallCleanupEffort).not.toBeNull();
      expect(row.overallCleanupEffort).not.toBe("XL");
    });

    it("is absent on a partial run, which keeps its counts", async () => {
      serve(
        [
          recentRun("run-1", {
            results: [
              result("run-1-sec", "SECURITY"),
              result("run-1-ops", "DEVOPS", { gradeRefined: null, findingsCompleteAt: null }),
            ],
          }),
        ],
        { "run-1-sec": { MEDIUM: 1 } }
      );

      const [row] = await load();

      expect(row).toMatchObject({
        overallGrade: null,
        score: null,
        overallCleanupEffort: null,
        findingCount: 1,
        severityCounts: { MEDIUM: 1 },
        coverage: {
          planned: 2,
          evaluated: 1,
          notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
          complete: false,
        },
      });
    });

    it.each(["RUNNING", "FAILED"])(
      "is absent on a %s run, which keeps the findings it has so far",
      async (status) => {
        serve([recentRun("run-1", { status, results: [result("run-1-sec", "SECURITY")] })], {
          "run-1-sec": { HIGH: 1 },
        });

        const [row] = await load();

        expect(row).toMatchObject({
          status,
          overallGrade: null,
          score: null,
          overallCleanupEffort: null,
          coverage: null,
          findingCount: 1,
        });
      }
    );

    it("reads the findings of all the runs once, and returns no plan and no results", async () => {
      serve([recentRun("run-1"), recentRun("run-2"), recentRun("run-3", { status: "FAILED" })]);

      const rows = await load();

      const perResult = mockFindingGroupBy.mock.calls.filter(([args]) =>
        args.by.includes("auditResultId")
      );
      expect(perResult).toHaveLength(1);
      for (const row of rows) {
        expect(row).not.toHaveProperty("phasePlan");
        expect(row).not.toHaveProperty("results");
      }
      const [{ select }] = mockAuditRunFindMany.mock.calls.find(
        ([args]) => "retryCount" in args.select
      )!;
      expect(JSON.stringify(select)).not.toMatch(/markdown|overall|scoreRefined/);
    });
  });
});
