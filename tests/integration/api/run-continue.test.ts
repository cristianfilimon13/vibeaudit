import { describe, it, expect, vi, beforeEach } from "vitest";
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

const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());

// Continue does not flip a terminal run to PENDING in place,
// so the route only reads the run — no updateMany, no queue enqueue, no auditPrompt count.
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
    },
  },
}));

import { POST } from "@/app/api/runs/[id]/continue/route";

const session = { user: { id: "user-1", isSuperAdmin: false } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://localhost/api/runs/run-1/continue", {
    method: "POST",
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
});

describe("POST /api/runs/[id]/continue", () => {
  it("requires auth", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await POST(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(401);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when run not found for this user", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(404);
  });

  it("hard-rejects a COMPLETED run with 409 and hint=comparative (no in-place re-open)", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-1", status: "COMPLETED" });

    const res = await POST(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ status: "COMPLETED", hint: "comparative" });
    expect(body.error).toMatch(/already completed/i);
  });

  it("hard-rejects a FAILED run with 409 and hint=new", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-1", status: "FAILED" });

    const res = await POST(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ status: "FAILED", hint: "new" });
  });

  it("hard-rejects a CANCELED run with 409 and hint=new", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-1", status: "CANCELED" });

    const res = await POST(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ status: "CANCELED", hint: "new" });
  });

  it.each(["PREPARING_CLONE", "PENDING", "RUNNING", "PARSING", "REFINING", "RECONCILING", "AWAITING_CHECKLIST_APPROVAL"] as const)(
    "returns 202 idempotently for a still-active run (%s) — no mutation",
    async (status) => {
      mockAuditRunFindFirst.mockResolvedValue({ id: "run-1", status });

      const res = await POST(makeReq(), makeCtx("run-1"));

      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body).toEqual({ runId: "run-1", status, reason: "already_active" });
    }
  );

  it("scopes the lookup to the owner and live rows", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-1", status: "RUNNING" });

    await POST(makeReq(), makeCtx("run-1"));

    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "run-1",
          project: { userId: "user-1", deletedAt: null },
          deletedAt: null,
        }),
      })
    );
  });
});
