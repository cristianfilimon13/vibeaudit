import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  db: {
    auditResult: { findFirst: vi.fn(), findMany: vi.fn() },
    finding: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/logger", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (read: (tx: typeof mocks.db) => unknown) => read(mocks.db),
  },
}));

import { GET } from "@/app/api/runs/[id]/domains/[domain]/history/route";

const live = {
  id: "live",
  auditRunId: "run",
  auditPromptId: "prompt",
  createdAt: new Date("2026-11-30T12:00:00Z"),
  deletedAt: null,
  grade: "E",
  gradeRefined: null,
  findingsCompleteAt: new Date("2026-11-30T12:01:00Z"),
  auditRun: { runNumber: 7, project: { name: "Shopfront" } },
};

const older = {
  ...live,
  id: "old",
  createdAt: new Date("2026-11-29T12:00:00Z"),
  deletedAt: live.createdAt,
  findingsCompleteAt: null,
  olderMatches: [{ status: "PENDING" }],
};

const previous = {
  ...older,
  id: "previous",
  createdAt: new Date("2026-11-28T12:00:00Z"),
  deletedAt: older.createdAt,
  olderMatches: [],
};

function getHistory(domain = "SECURITY") {
  const params = Promise.resolve({ id: "run", domain });
  return GET(new NextRequest(`http://localhost/api/runs/run/domains/${domain}/history`), { params });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "owner" } });
  mocks.db.auditResult.findFirst.mockResolvedValue(live);
  mocks.db.auditResult.findMany.mockResolvedValue([]);
  mocks.db.finding.findMany.mockResolvedValue([]);
});

describe("GET domain history", () => {
  it("requires authentication before validating the domain or querying", async () => {
    mocks.auth.mockResolvedValue(null);

    expect((await getHistory("INVALID")).status).toBe(401);
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("rejects an invalid domain before querying", async () => {
    expect((await getHistory("INVALID")).status).toBe(400);
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it.each(["run owned by another user", "deleted project", "domain without a live result"])(
    "returns 404 on a %s",
    async () => {
      mocks.db.auditResult.findFirst.mockResolvedValue(null);

      expect((await getHistory()).status).toBe(404);
      expect(mocks.db.auditResult.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          auditRunId: "run",
          auditRun: {
            status: "COMPLETED",
            deletedAt: null,
            project: { userId: "owner", deletedAt: null },
          },
          deletedAt: null,
          auditPrompt: { domain: "SECURITY" },
        },
      }));
      expect(mocks.db.auditResult.findMany).not.toHaveBeenCalled();
    },
  );

  it("returns an empty history for a first result", async () => {
    const response = await getHistory();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      live: {
        resultId: live.id,
        createdAt: live.createdAt.toISOString(),
        supersededAt: null,
        grade: "A",
        score: 95,
        visibleFindingCount: 0,
        matchState: null,
        certified: true,
      },
      history: [],
      run: { runNumber: 7, projectName: "Shopfront" },
    });
  });

  it("batches the newest twenty graded replacements and counts from each visibility window", async () => {
    mocks.db.auditResult.findMany.mockResolvedValue([older, previous]);
    mocks.db.finding.findMany.mockResolvedValue([
      { auditResultId: live.id, status: "OPEN", severity: "HIGH", reviewedSeverity: "MEDIUM" },
      { auditResultId: older.id, status: "FALSE_POSITIVE", severity: "CRITICAL", reviewedSeverity: null },
      { auditResultId: older.id, status: "RESOLVED", severity: "LOW", reviewedSeverity: null },
    ]);

    const response = await getHistory();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      live: {
        resultId: live.id,
        createdAt: live.createdAt.toISOString(),
        supersededAt: null,
        grade: "C",
        score: 75,
        visibleFindingCount: 1,
        matchState: null,
        certified: true,
      },
      history: [
        {
          resultId: older.id,
          createdAt: older.createdAt.toISOString(),
          supersededAt: older.deletedAt.toISOString(),
          grade: "B",
          score: 85,
          visibleFindingCount: 2,
          matchState: "PENDING",
          certified: false,
        },
        {
          resultId: previous.id,
          createdAt: previous.createdAt.toISOString(),
          supersededAt: previous.deletedAt.toISOString(),
          grade: "A",
          score: 95,
          visibleFindingCount: 0,
          matchState: "NONE",
          certified: false,
        },
      ],
      run: { runNumber: 7, projectName: "Shopfront" },
    });
    const query: Prisma.AuditResultFindManyArgs = mocks.db.auditResult.findMany.mock.calls[0][0];
    expect(query).toMatchObject({
      where: {
        auditRunId: "run",
        auditPromptId: "prompt",
        deletedAt: { not: null },
        OR: [{ gradeRefined: { not: null } }, { grade: { not: null } }],
      },
      orderBy: { deletedAt: "desc" },
      take: 20,
      select: {
        olderMatches: { where: { auditRunId: "run", newerResultId: live.id }, select: { status: true } },
      },
    });
    expect(mocks.db.finding.findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        OR: [live, older, previous].map(({ id, deletedAt }) => ({
          auditResultId: id,
          visibleInReport: true,
          deletedAt,
        })),
      },
      select: { auditResultId: true, status: true, severity: true, reviewedSeverity: true },
    });
  });

  it("does not invent a grade for an ungraded live result", async () => {
    mocks.db.auditResult.findFirst.mockResolvedValue({ ...live, grade: null });

    const response = await getHistory();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      live: { grade: null, score: null, visibleFindingCount: 0 },
    });
  });

  it("shows no grade for failed results that refinement graded from static findings", async () => {
    const failed = { grade: null, gradeRefined: "D", findingsCompleteAt: null };
    mocks.db.auditResult.findFirst.mockResolvedValue({ ...live, ...failed });
    mocks.db.auditResult.findMany.mockResolvedValue([{ ...older, ...failed }, previous]);
    mocks.db.finding.findMany.mockResolvedValue([
      { auditResultId: live.id, status: "FIXED", severity: "HIGH", reviewedSeverity: null },
    ]);

    const body = await (await getHistory()).json();

    expect(body.live).toMatchObject({ grade: null, score: null, visibleFindingCount: 1 });
    expect(body.history).toMatchObject([
      { resultId: older.id, grade: null, score: null },
      { resultId: previous.id, grade: "A", score: 95 },
    ]);
  });
});
