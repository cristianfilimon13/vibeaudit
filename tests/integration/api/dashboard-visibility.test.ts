import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockProjectCount = vi.hoisted(() => vi.fn());
const mockProjectFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunCount = vi.hoisted(() => vi.fn());
const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunGroupBy = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return {
    ...original,
    getAuthSession: mockGetAuthSession,
    serverError: (error: unknown) =>
      Response.json(
        { error: error instanceof Error ? error.message : "Internal server error" },
        { status: 500 }
      ),
  };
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

describe("GET /api/dashboard visibility filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockProjectCount.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    mockProjectFindMany.mockResolvedValue([{ id: "project-1", name: "Project 1" }]);
    mockAuditRunCount.mockResolvedValue(5);
    mockFindingCount.mockResolvedValueOnce(7).mockResolvedValueOnce(3).mockResolvedValueOnce(1);
    mockFindingGroupBy
      .mockResolvedValueOnce([{ severity: "HIGH", _count: { _all: 7 } }])
      .mockResolvedValueOnce([
        { auditResultId: "result-1", severity: "HIGH", reviewedSeverity: null, _count: { _all: 2 } },
      ]);
    mockAuditRunFindMany.mockImplementation((args: { select?: Record<string, unknown> }) => {
      if (args.select?.project) {
        return Promise.resolve([
          {
            id: "run-1",
            status: "COMPLETED",
            retryCount: 0,
            completedAt: new Date("2026-05-23T00:00:00.000Z"),
            createdAt: new Date("2026-05-23T00:00:00.000Z"),
            startedAt: new Date("2026-05-23T00:00:00.000Z"),
            errorMessage: null,
            project: { id: "project-1", name: "Project 1" },
            phasePlan: [["SECURITY"]],
            results: [
              {
                id: "result-1",
                grade: null,
                gradeRefined: "D",
                findingsCompleteAt: new Date("2026-05-23T00:00:00.000Z"),
                createdAt: new Date("2026-05-23T00:00:00.000Z"),
                auditPrompt: { domain: "SECURITY" },
              },
            ],
          },
        ]);
      }

      if (args.select?.createdAt) {
        return Promise.resolve([{ createdAt: new Date("2026-05-22T00:00:00.000Z") }]);
      }

      return Promise.resolve([{ id: "run-1", projectId: "project-1" }]);
    });
    mockAuditRunGroupBy.mockResolvedValue([{ status: "COMPLETED", _count: { _all: 5 } }]);
  });

  it("applies visible-only filters to dashboard finding aggregates", async () => {
    const res = await GET();

    if (res.status !== 200) {
      const body = await res.json();
      throw new Error(`dashboard route failed: ${JSON.stringify(body)}`);
    }
    expect(mockFindingCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "OPEN", visibleInReport: true }),
      })
    );
    expect(mockFindingGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "OPEN", visibleInReport: true }),
      })
    );
    // The counts of the recent runs: what the grade counts, nothing the user closed.
    expect(mockFindingGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          auditResultId: { in: ["result-1"] },
          deletedAt: null,
          visibleInReport: true,
          status: { in: ["OPEN", "RESOLVED"] },
        },
      })
    );
    expect(mockFindingCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: expect.any(Object), visibleInReport: true }),
      })
    );
    expect(mockFindingCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { not: "OPEN" },
          visibleInReport: true,
        }),
      })
    );

    const body = await res.json();
    expect(body.stats.openFindings).toBe(7);
    expect(body.recentRuns[0]).toMatchObject({
      id: "run-1",
      findingCount: 2,
      severityCounts: { CRITICAL: 0, HIGH: 2, MEDIUM: 0, LOW: 0, INFO: 0 },
    });
  });
});
