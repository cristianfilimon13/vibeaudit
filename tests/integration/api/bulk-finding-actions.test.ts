import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { FindingStatus } from "@/generated/prisma";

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
const mockFindingUpdateMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

interface MockFindingDelegate {
  groupBy: (...args: unknown[]) => unknown;
  updateMany: (...args: unknown[]) => unknown;
}

interface MockTransactionClient {
  finding: MockFindingDelegate;
}

vi.mock("@/lib/prisma", () => {
  const tx: MockTransactionClient = {
    finding: {
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
      updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
    },
  };

  return {
    prisma: {
      auditRun: {
        findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      },
      finding: tx.finding,
      $transaction: (callback: (client: MockTransactionClient) => unknown) =>
        mockTransaction(callback),
    },
  };
});

import { POST as markResolved } from "@/app/api/runs/[id]/findings/mark-resolved/route";
import { GET as statusSummary } from "@/app/api/runs/[id]/findings/status-summary/route";

const mockSession = { user: { id: "user-1" } };
const mockRun = {
  id: "run-1",
  status: "COMPLETED",
  project: { name: "Test Project" },
};

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeGet = () =>
  new NextRequest("http://localhost/api/runs/run-1/findings/status-summary");
const makePost = () =>
  new NextRequest("http://localhost/api/runs/run-1/findings/mark-resolved", {
    method: "POST",
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(mockSession);
  mockAuditRunFindFirst.mockResolvedValue(mockRun);
  mockFindingGroupBy.mockResolvedValue([
    { status: FindingStatus.OPEN, _count: { _all: 3 } },
    { status: FindingStatus.RESOLVED, _count: { _all: 2 } },
    { status: FindingStatus.FIXED, _count: { _all: 1 } },
  ]);
  mockFindingUpdateMany.mockResolvedValue({ count: 3 });
  mockTransaction.mockImplementation((callback: (client: MockTransactionClient) => unknown) =>
    callback({
      finding: {
        groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
        updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
      },
    })
  );
});

describe("bulk finding action APIs", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const summaryRes = await statusSummary(makeGet(), makeCtx("run-1"));
    const markRes = await markResolved(makePost(), makeCtx("run-1"));

    expect(summaryRes.status).toBe(401);
    expect(markRes.status).toBe(401);
  });

  it("returns 404 when run is missing or not owned", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const summaryRes = await statusSummary(makeGet(), makeCtx("run-1"));
    const markRes = await markResolved(makePost(), makeCtx("run-1"));

    expect(summaryRes.status).toBe(404);
    expect(markRes.status).toBe(404);
  });

  it("scopes run lookup to session user and non-deleted project", async () => {
    await statusSummary(makeGet(), makeCtx("run-1"));

    expect(mockAuditRunFindFirst).toHaveBeenCalledWith({
      where: {
        id: "run-1",
        project: { userId: "user-1", deletedAt: null },
        deletedAt: null,
      },
      select: { id: true },
    });
  });

  it("returns 404 when project is soft-deleted (status-summary)", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    const res = await statusSummary(makeGet(), makeCtx("run-1"));
    expect(res.status).toBe(404);
  });

  it("returns 404 when project is soft-deleted (mark-resolved)", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    const res = await markResolved(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(404);
  });

  it("returns exact visible status counts and eligible counts", async () => {
    const res = await statusSummary(makeGet(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.visibleByStatus).toMatchObject({
      OPEN: 3,
      RESOLVED: 2,
      FIXED: 1,
      ACCEPTED_RISK: 0,
      FALSE_POSITIVE: 0,
    });
    expect(body.eligible).toEqual({
      markAllAsResolved: 3,
      recheckResolved: 2,
    });
    expect(mockFindingGroupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: {
        auditResult: { auditRunId: "run-1" },
        visibleInReport: true,
        deletedAt: null,
      },
      _count: { _all: true },
    });
  });

  it("requires a completed run for mark-resolved", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ ...mockRun, status: "RUNNING" });

    const res = await markResolved(makePost(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("completed");
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  it("bulk marks visible open findings and leaves other states untouched", async () => {
    const res = await markResolved(makePost(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.updated).toBe(3);
    expect(mockFindingUpdateMany).toHaveBeenCalledWith({
      where: {
        status: FindingStatus.OPEN,
        visibleInReport: true,
        deletedAt: null,
        auditResult: { auditRunId: "run-1" },
      },
      data: {
        status: FindingStatus.RESOLVED,
        acceptedRiskId: null,
        markMovedFromId: null,
        resolvedAt: expect.any(Date) as Date,
      },
    });
  });

  it("returns updated zero when no visible open findings are eligible", async () => {
    mockFindingUpdateMany.mockResolvedValue({ count: 0 });
    mockFindingGroupBy.mockResolvedValue([
      { status: FindingStatus.FIXED, _count: { _all: 2 } },
    ]);

    const res = await markResolved(makePost(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.updated).toBe(0);
    expect(body.summary.eligible.markAllAsResolved).toBe(0);
  });
});
