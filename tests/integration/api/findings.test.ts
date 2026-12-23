import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

const mockFindingFindFirst = vi.hoisted(() => vi.fn());
const db = vi.hoisted(() => ({ inTransaction: false }));
const mockLock = vi.hoisted(() => vi.fn());
const mockFindingUpdateMany = vi.hoisted(() => vi.fn());
const mockAcceptedRiskFindFirst = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: async function (run: (tx: unknown) => Promise<unknown>) {
      db.inTransaction = true;
      try {
        return await run(this);
      } finally {
        db.inTransaction = false;
      }
    },
    $queryRaw: (...args: unknown[]) => mockLock(...args),
    finding: {
      findFirst: (...a: unknown[]) => mockFindingFindFirst(...a),
      updateMany: (...a: unknown[]) => mockFindingUpdateMany(...a),
    },
    acceptedRisk: {
      findFirst: (...a: unknown[]) => mockAcceptedRiskFindFirst(...a),
    },
  },
}));

import { PATCH } from "@/app/api/findings/[id]/route";

const mockSession = { user: { id: "user-1" } };
const mockFinding = {
  id: "finding-1",
  status: "OPEN",
  acceptedRiskId: null,
  acceptedRisk: null,
  auditResult: {
    auditRun: { projectId: "project-1" },
  },
};
const now = new Date("2026-12-16T00:00:00.000Z");

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makePatch = (body: object) =>
  new NextRequest("http://localhost/api/findings/finding-1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  mockGetAuthSession.mockResolvedValue(mockSession);
  mockFindingFindFirst.mockResolvedValue(mockFinding);
  mockLock.mockResolvedValue([mockFinding]);
  mockFindingUpdateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PATCH /api/findings/[id]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await PATCH(makePatch({ status: "OPEN" }), makeCtx("finding-1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when finding not found", async () => {
    mockFindingFindFirst.mockResolvedValue(null);
    const res = await PATCH(makePatch({ status: "OPEN" }), makeCtx("finding-1"));
    expect(res.status).toBe(404);
  });

  it("rejects the removed ACCEPTED status (merged into ACCEPTED_RISK)", async () => {
    const res = await PATCH(makePatch({ status: "ACCEPTED" }), makeCtx("finding-1"));
    expect(res.status).toBe(400);
  });

  it.each([null, new Date(now.getTime() + 1)])(
    "updates to ACCEPTED_RISK when expiresAt is %s",
    async (expiresAt) => {
      mockAcceptedRiskFindFirst.mockResolvedValue({
        id: "risk-1",
        projectId: "project-1",
        expiresAt,
      });
      const updatedFinding = {
        ...mockFinding,
        status: "ACCEPTED_RISK",
        acceptedRiskId: "risk-1",
        acceptedRisk: { arId: "AR-001", title: "SQL risk" },
      };
      mockFindingFindFirst.mockResolvedValueOnce(mockFinding).mockResolvedValue(updatedFinding);

      const res = await PATCH(
        makePatch({ status: "ACCEPTED_RISK", acceptedRiskId: "risk-1" }),
        makeCtx("finding-1")
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        status: "ACCEPTED_RISK",
        acceptedRiskId: "risk-1",
        acceptedRisk: { arId: "AR-001", title: "SQL risk" },
      });
      expect(mockFindingFindFirst).toHaveBeenLastCalledWith(expect.objectContaining({
        where: expect.objectContaining({ id: "finding-1", deletedAt: null }),
        include: { acceptedRisk: { select: { arId: true, title: true } } },
      }));
    }
  );

  it.each([new Date(now.getTime() - 1), now])(
    "rejects an accepted risk expiring at %s without changing the finding",
    async (expiresAt) => {
      mockAcceptedRiskFindFirst.mockResolvedValue({
        id: "risk-1",
        projectId: "project-1",
        expiresAt,
      });

      const res = await PATCH(
        makePatch({ status: "ACCEPTED_RISK", acceptedRiskId: "risk-1" }),
        makeCtx("finding-1")
      );

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: "This accepted risk has expired. Create a new one.",
      });
      expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    }
  );

  it("returns the locked error when the conditional write changes no finding", async () => {
    mockFindingUpdateMany.mockResolvedValue({ count: 0 });

    const res = await PATCH(makePatch({ status: "OPEN" }), makeCtx("finding-1"));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: "Fixed findings are locked" });
    expect(mockFindingFindFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "finding-1", deletedAt: null }),
    }));
  });

  it("returns 404 when a finding or its project disappears before the write", async () => {
    mockFindingFindFirst.mockResolvedValueOnce(mockFinding).mockResolvedValue(null);
    mockFindingUpdateMany.mockResolvedValue({ count: 0 });
    const res = await PATCH(makePatch({ status: "RESOLVED" }), makeCtx("finding-1"));
    expect(res.status).toBe(404);
  });

  it("checks risk expiry after waiting for a row lock", async () => {
    mockAcceptedRiskFindFirst.mockResolvedValue({
      id: "risk-1", expiresAt: new Date(now.getTime() + 1_000),
    });
    mockLock.mockImplementationOnce(async () => {
      vi.setSystemTime(now.getTime() + 1_000);
      return [mockFinding];
    });
    const res = await PATCH(makePatch({ status: "ACCEPTED_RISK", acceptedRiskId: "risk-1" }), makeCtx("finding-1"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/expired/);
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  it("returns our change even when another writer reopens the finding at commit", async () => {
    let status = "OPEN";
    mockFindingFindFirst.mockImplementation(async () => ({ ...mockFinding, status }));
    mockFindingUpdateMany.mockImplementation(async ({ data }) => {
      // A competing writer can commit between independent statements.
      status = db.inTransaction ? data.status : "OPEN";
      return { count: 1 };
    });
    const res = await PATCH(makePatch({ status: "RESOLVED" }), makeCtx("finding-1"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ status: "RESOLVED" });
  });

  it("scopes the conditional write to a live, owned finding that is not fixed", async () => {
    const res = await PATCH(makePatch({ status: "RESOLVED" }), makeCtx("finding-1"));

    expect(res.status).toBe(200);
    expect(mockFindingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "finding-1",
        deletedAt: null,
        status: { not: "FIXED" },
        auditResult: {
          deletedAt: null,
          auditRun: {
            deletedAt: null,
            project: { userId: "user-1", deletedAt: null },
          },
        },
      },
      data: {
        status: "RESOLVED",
        acceptedRiskId: null,
        markMovedFromId: null,
        resolvedAt: now,
      },
    });
  });

  it("returns 400 when ACCEPTED_RISK without acceptedRiskId", async () => {
    const res = await PATCH(
      makePatch({ status: "ACCEPTED_RISK" }),
      makeCtx("finding-1")
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when acceptedRisk belongs to a different project", async () => {
    mockAcceptedRiskFindFirst.mockResolvedValue(null);
    const res = await PATCH(
      makePatch({ status: "ACCEPTED_RISK", acceptedRiskId: "risk-other" }),
      makeCtx("finding-1")
    );
    expect(res.status).toBe(400);
  });

  it("clears the risk and mark origin when reverting to OPEN", async () => {
    const previous = { ...mockFinding, status: "ACCEPTED_RISK", acceptedRiskId: "risk-1", markMovedFromId: "previous-finding" };
    mockFindingFindFirst.mockResolvedValue(previous);
    mockLock.mockResolvedValue([previous]);
    const res = await PATCH(makePatch({ status: "OPEN" }), makeCtx("finding-1"));
    expect(res.status).toBe(200);
    const updateCall = mockFindingUpdateMany.mock.calls[0][0];
    expect(updateCall.data).toMatchObject({ acceptedRiskId: null, markMovedFromId: null });
  });

  it("clears the mark origin when the accepted risk changes at the same status", async () => {
    const previous = { ...mockFinding, status: "ACCEPTED_RISK", acceptedRiskId: "risk-1", markMovedFromId: "previous-finding" };
    mockFindingFindFirst.mockResolvedValue(previous);
    mockLock.mockResolvedValue([previous]);
    mockAcceptedRiskFindFirst.mockResolvedValue({ id: "risk-2", expiresAt: null });

    const res = await PATCH(
      makePatch({ status: "ACCEPTED_RISK", acceptedRiskId: "risk-2" }),
      makeCtx("finding-1")
    );

    expect(res.status).toBe(200);
    expect(mockFindingUpdateMany.mock.calls[0][0].data).toMatchObject({
      status: "ACCEPTED_RISK",
      acceptedRiskId: "risk-2",
      markMovedFromId: null,
    });
  });

  it("keeps the mark origin when the status and accepted risk are unchanged", async () => {
    const previous = { ...mockFinding, status: "ACCEPTED_RISK", acceptedRiskId: "risk-1", markMovedFromId: "previous-finding" };
    mockFindingFindFirst.mockResolvedValue(previous);
    mockLock.mockResolvedValue([previous]);
    mockAcceptedRiskFindFirst.mockResolvedValue({ id: "risk-1", expiresAt: null });

    const res = await PATCH(
      makePatch({ status: "ACCEPTED_RISK", acceptedRiskId: "risk-1" }),
      makeCtx("finding-1")
    );

    expect(res.status).toBe(200);
    expect(mockFindingUpdateMany.mock.calls[0][0].data).not.toHaveProperty("markMovedFromId");
  });

  it("does not allow status changes after a finding is fixed", async () => {
    mockFindingFindFirst.mockResolvedValue({ ...mockFinding, status: "FIXED" });

    const res = await PATCH(makePatch({ status: "RESOLVED" }), makeCtx("finding-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Fixed findings are locked");
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });
});
