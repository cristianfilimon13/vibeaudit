import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

// The route sweeps the run's queue entries. Its own behaviour is
// covered in tests/unit/lib/queue/run-jobs.test.ts; here it must simply not
// reach a real Redis connection.
const mockRemoveQueuedJobsForRun = vi.hoisted(() => vi.fn().mockResolvedValue(0));

vi.mock("@/lib/queue/run-jobs", () => ({
  removeQueuedJobsForRun: (...args: unknown[]) => mockRemoveQueuedJobsForRun(...args),
  hasPendingJobForRun: vi.fn().mockResolvedValue(false),
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());

// The route cancels via transitionRun (run-transitions.ts), which runs
// the real conditional updateMany + findUnique against this mocked prisma.
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
    },
  },
}));

import { POST } from "@/app/api/runs/[id]/cancel/route";

const session = { user: { id: "user-1" } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://localhost/api/runs/r1/cancel", { method: "POST" });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  // Default: the conditional transition applies, response re-fetch returns the row.
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockAuditRunFindUnique.mockResolvedValue({
    id: "r1",
    status: "CANCELED",
    canceledAt: new Date(),
    canceledBy: "user-1",
  });
});

describe("POST /api/runs/[id]/cancel", () => {
  it("returns 401 when no session", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await POST(makeReq(), makeCtx("r1"));

    expect(res.status).toBe(401);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when run does not exist for this user", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq(), makeCtx("r1"));

    expect(res.status).toBe(404);
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["COMPLETED", "FAILED", "CANCELED"] as const)(
    "returns 409 when run is already terminal (%s) — fast pre-check, no write",
    async (status) => {
      mockAuditRunFindFirst.mockResolvedValue({ id: "r1", projectId: "p1", status });

      const res = await POST(makeReq(), makeCtx("r1"));

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toEqual({ error: "run_already_terminal", status });
      expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
    }
  );

  it.each([
    "PREPARING_CLONE",
    "PREPARING_INDEX",
    "PREPARING_PROMPTS",
    "PENDING",
    "RUNNING",
    "REFINING",
  ] as const)("cancels active run in status=%s via the transition guard", async (status) => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "r1", projectId: "p1", status });

    const res = await POST(makeReq(), makeCtx("r1"));

    expect(res.status).toBe(200);
    expect(mockRemoveQueuedJobsForRun).toHaveBeenCalledWith("r1", "p1");
    // Conditional update: guarded on CANCELED's valid-from (active statuses), terminal
    // sources excluded, and the cancel metadata written.
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "r1",
          status: { in: expect.arrayContaining(["RUNNING", "PENDING"]) },
        }),
        data: expect.objectContaining({
          status: "CANCELED",
          canceledBy: "user-1",
          errorMessage: "Canceled by user",
        }),
      })
    );
    expect(mockAuditRunUpdateMany.mock.calls[0][0].where.status.in).not.toContain(
      "COMPLETED"
    );
  });

  it("closes the cancel race: run finishes between read and write → 0 rows → 409, no flip", async () => {
    // findFirst saw it active, but the run reached COMPLETED before the conditional
    // update ran, so updateMany matches 0 rows. Must fail closed (never COMPLETED→CANCELED).
    mockAuditRunFindFirst.mockResolvedValue({ id: "r1", status: "RUNNING" });
    mockAuditRunUpdateMany.mockResolvedValue({ count: 0 });
    mockAuditRunFindUnique.mockResolvedValue({ status: "COMPLETED" });

    const res = await POST(makeReq(), makeCtx("r1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ error: "run_already_terminal", status: "COMPLETED" });
  });

  it("scopes findFirst via project.userId and respects soft delete on both layers", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "r1", status: "RUNNING" });

    await POST(makeReq(), makeCtx("r1"));

    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "r1",
          project: { userId: "user-1", deletedAt: null },
          deletedAt: null,
        }),
      })
    );
  });
});
