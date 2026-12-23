import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());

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
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
  },
}));

import { GET } from "@/app/api/runs/[id]/status/route";

const makeReq = () => new NextRequest("http://localhost/api/runs/run-1/status");
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

const finishedAt = new Date("2026-05-22T01:00:00.000Z");
const evaluatedResult = (id: string, domain: string) => ({
  id,
  grade: null,
  gradeRefined: "A",
  findingsCompleteAt: finishedAt,
  createdAt: finishedAt,
  auditPrompt: { domain },
});

describe("GET /api/runs/[id]/status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1",
      status: "RUNNING",
      retryCount: 2,
      overallGrade: null,
      overallGradeRefined: null,
      errorMessage: null,
      startedAt: new Date("2026-05-22T00:00:00.000Z"),
      completedAt: null,
      phasePlan: null,
      results: [],
      _count: { results: 6 },
    });
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(401);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("returns 404 for missing or cross-tenant runs", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("other-run"));

    expect(res.status).toBe(404);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "other-run",
          project: { userId: "user-1", deletedAt: null },
          deletedAt: null,
        },
      })
    );
  });

  it("returns retryCount for live polling", async () => {
    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ retryCount: true }),
      })
    );
    expect(body).toMatchObject({
      id: "run-1",
      status: "RUNNING",
      retryCount: 2,
    });
  });

  describe("coverage", () => {
    function completedRun(results: ReturnType<typeof evaluatedResult>[]) {
      mockAuditRunFindFirst.mockResolvedValue({
        id: "run-1",
        status: "COMPLETED",
        retryCount: 0,
        overallGrade: "B",
        overallGradeRefined: "A",
        errorMessage: null,
        startedAt: new Date("2026-05-22T00:00:00.000Z"),
        completedAt: finishedAt,
        phasePlan: [["SECURITY"], ["TESTING"]],
        results,
        _count: { results: results.length },
      });
    }

    it("returns no overall grade for an older partial run that stored one", async () => {
      completedRun([evaluatedResult("r1", "SECURITY")]);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.overallGrade).toBeNull();
      expect(body.coverage).toEqual({
        basis: "plan",
        planned: 2,
        evaluated: 1,
        notEvaluated: [{ domain: "TESTING", outcome: "MISSING" }],
        complete: false,
      });
    });

    it("returns the frozen grade of a run whose every domain was audited", async () => {
      completedRun([evaluatedResult("r1", "SECURITY"), evaluatedResult("r2", "TESTING")]);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.overallGrade).toBe("A");
      expect(body.coverage).toMatchObject({ planned: 2, evaluated: 2, complete: true });
    });

    it("does not report a pending domain as missing while the run is active", async () => {
      mockAuditRunFindFirst.mockResolvedValue({
        ...(await mockAuditRunFindFirst()),
        phasePlan: [["SECURITY"], ["TESTING"]],
        results: [evaluatedResult("r1", "SECURITY")],
      });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.status).toBe("RUNNING");
      expect(body.coverage).toEqual({
        basis: "plan", planned: 2, evaluated: 1, notEvaluated: [], complete: false,
      });
    });

    it("returns no overall grade for a canceled run whose every domain was audited", async () => {
      completedRun([evaluatedResult("r1", "SECURITY"), evaluatedResult("r2", "TESTING")]);
      mockAuditRunFindFirst.mockResolvedValue({
        ...(await mockAuditRunFindFirst()), status: "CANCELED",
      });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.overallGrade).toBeNull();
      expect(body.coverage).toMatchObject({ evaluated: 2, complete: true });
    });

    it("reads live results without their report text and keeps them out of the response", async () => {
      completedRun([evaluatedResult("r1", "SECURITY")]);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      const { select } = mockAuditRunFindFirst.mock.calls[0][0];
      expect(select.phasePlan).toBe(true);
      expect(select.results.where).toEqual({ deletedAt: null });
      expect(select.results.select).not.toHaveProperty("markdownRaw");
      expect(Object.keys(body).sort()).toEqual([
        "_count",
        "completedAt",
        "coverage",
        "errorMessage",
        "id",
        "overallGrade",
        "retryCount",
        "startedAt",
        "status",
      ]);
      expect(body._count).toEqual({ results: 1 });
    });
  });
});
