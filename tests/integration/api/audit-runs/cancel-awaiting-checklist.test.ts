import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { RUN_TRANSITIONS } from "@/lib/audit/run-statuses";

// A run parked in AWAITING_CHECKLIST_APPROVAL holds the
// project's run slot for hours or days, so the user must be able to cancel it.
// The cancel route is unchanged — it works because CANCELED's valid-from set is
// RUN_SLOT_STATUSES, which includes the approval wait.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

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

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://localhost/api/runs/r1/cancel", { method: "POST" });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
});

describe("POST /api/runs/[id]/cancel — AWAITING_CHECKLIST_APPROVAL", () => {
  it("cancels an awaiting run: 200, status CANCELED, guarded on the run-slot statuses", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "r1",
      projectId: "p1",
      status: "AWAITING_CHECKLIST_APPROVAL",
    });
    // The real transitionRun applies the edge only when the current status is in
    // CANCELED's valid-from set; emulate the DB's conditional update.
    mockAuditRunUpdateMany.mockImplementation(
      async (args: { where: { status: { in: string[] } } }) => ({
        count: args.where.status.in.includes("AWAITING_CHECKLIST_APPROVAL") ? 1 : 0,
      })
    );
    mockAuditRunFindUnique.mockResolvedValue({
      id: "r1",
      status: "CANCELED",
      canceledAt: new Date(),
      canceledBy: "user-1",
    });

    const res = await POST(makeReq(), makeCtx("r1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.run.status).toBe("CANCELED");

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "r1",
          status: { in: [...RUN_TRANSITIONS.CANCELED] },
        },
        data: expect.objectContaining({
          status: "CANCELED",
          canceledBy: "user-1",
          errorMessage: "Canceled by user",
        }),
      })
    );
    expect(mockRemoveQueuedJobsForRun).toHaveBeenCalledWith("r1", "p1");
  });

  it("returns 404 for another user's awaiting run (ownership scoped in the lookup)", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq(), makeCtx("r1"));

    expect(res.status).toBe(404);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          project: { userId: "user-1", deletedAt: null },
        }),
      })
    );
    expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
  });
});
