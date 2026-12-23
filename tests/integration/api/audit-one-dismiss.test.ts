import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// A failed single-domain re-audit stays on the domain page until the user
// dismisses it. The dismiss removes the failed marker, never a live lock (the
// lock module owns that check).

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
vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
    },
  },
}));

const mockDismissFailure = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/audit-one-lock", () => ({
  dismissAuditOneFailure: (...a: unknown[]) => mockDismissFailure(...a),
}));

import { POST } from "@/app/api/projects/[id]/audit-one/dismiss/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
/** The dismiss names the failure the page shows by its start time. */
const makeReq = (body: unknown = { startedAt: 1_000 }) =>
  new NextRequest("http://localhost/api/projects/p1/audit-one/dismiss", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });
  mockProjectFindFirst.mockResolvedValue({ id: "p1" });
  mockDismissFailure.mockResolvedValue(true);
});

describe("POST /api/projects/[id]/audit-one/dismiss", () => {
  it("returns 401 without a session", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await POST(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(401);
    expect(mockDismissFailure).not.toHaveBeenCalled();
  });

  it("returns 404 for a project the user does not own", async () => {
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(404);
    expect(mockProjectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "p1", userId: "user-1", deletedAt: null },
      })
    );
    expect(mockDismissFailure).not.toHaveBeenCalled();
  });

  it("dismisses the project's failed re-audit", async () => {
    const res = await POST(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dismissed: true });
    expect(mockDismissFailure).toHaveBeenCalledWith("p1", 1_000);
  });

  it("dismisses a failure that has no start time", async () => {
    const res = await POST(makeReq({ startedAt: null }), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(mockDismissFailure).toHaveBeenCalledWith("p1", null);
  });

  // Without the failure's identity the dismiss could remove a newer failure
  // that another tab started and the user never saw.
  it("returns 400 when the body does not name the failure", async () => {
    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockDismissFailure).not.toHaveBeenCalled();
  });

  it("returns 400 when startedAt is not an epoch in ms", async () => {
    const res = await POST(makeReq({ startedAt: "yesterday" }), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockDismissFailure).not.toHaveBeenCalled();
  });

  it("returns 400 without a JSON body", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/projects/p1/audit-one/dismiss", { method: "POST" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(400);
    expect(mockDismissFailure).not.toHaveBeenCalled();
  });

  it("says so when there was no failure to dismiss", async () => {
    mockDismissFailure.mockResolvedValue(false);

    const res = await POST(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dismissed: false });
  });
});
