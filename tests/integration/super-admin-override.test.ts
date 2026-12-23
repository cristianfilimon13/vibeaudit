import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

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
const mockProjectUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      update: (...a: unknown[]) => mockProjectUpdate(...a),
    },
  },
}));

import { POST } from "@/app/api/projects/[id]/usage/override/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object) =>
  new NextRequest("http://localhost/api/projects/p1/usage/override", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/projects/[id]/usage/override", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await POST(makeReq({ extraUsd: 10 }), makeCtx("p1"));
    expect(res.status).toBe(401);
  });

  it("returns 403 when user is not super-admin", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", isSuperAdmin: false },
    });
    const res = await POST(makeReq({ extraUsd: 10 }), makeCtx("p1"));
    expect(res.status).toBe(403);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 404 when project not found", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", isSuperAdmin: true },
    });
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await POST(makeReq({ extraUsd: 10 }), makeCtx("p1"));
    expect(res.status).toBe(404);
  });

  it("grants cumulative override to any project (skip ownership)", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", isSuperAdmin: true },
    });
    const projectCreatedAt = new Date();
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: projectCreatedAt,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockProjectUpdate.mockImplementation(async ({ data }: { data: { capOverrideUsd: Prisma.Decimal; capOverrideExpiresAt: Date } }) => ({
      capOverrideUsd: data.capOverrideUsd,
      capOverrideExpiresAt: data.capOverrideExpiresAt,
    }));

    const res = await POST(makeReq({ extraUsd: 10 }), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.capOverrideUsd).toBe(10);
    expect(() => new Date(body.capOverrideExpiresAt).toISOString()).not.toThrow();

    // findFirst called without userId scoping (super-admin can access any project)
    const findFirstCall = mockProjectFindFirst.mock.calls[0][0];
    expect(findFirstCall.where).not.toHaveProperty("userId");
  });

  it("adds cumulatively to existing active override", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", isSuperAdmin: true },
    });
    const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1_000);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      capOverrideUsd: new Prisma.Decimal("10"),
      capOverrideExpiresAt: future,
    });
    mockProjectUpdate.mockImplementation(async ({ data }: { data: { capOverrideUsd: Prisma.Decimal; capOverrideExpiresAt: Date } }) => ({
      capOverrideUsd: data.capOverrideUsd,
      capOverrideExpiresAt: data.capOverrideExpiresAt,
    }));

    const res = await POST(makeReq({ extraUsd: 5 }), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.capOverrideUsd).toBe(15);
  });

  it("resets from expired override and adds fresh", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", isSuperAdmin: true },
    });
    const expired = new Date(Date.now() - 10 * 24 * 60 * 60 * 1_000);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      capOverrideUsd: new Prisma.Decimal("20"),
      capOverrideExpiresAt: expired,
    });
    mockProjectUpdate.mockImplementation(async ({ data }: { data: { capOverrideUsd: Prisma.Decimal; capOverrideExpiresAt: Date } }) => ({
      capOverrideUsd: data.capOverrideUsd,
      capOverrideExpiresAt: data.capOverrideExpiresAt,
    }));

    const res = await POST(makeReq({ extraUsd: 10 }), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.capOverrideUsd).toBe(10);
  });

  it("sets capOverrideExpiresAt to current cycle end", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", isSuperAdmin: true },
    });
    const createdAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1_000);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockProjectUpdate.mockImplementation(async ({ data }: { data: { capOverrideUsd: Prisma.Decimal; capOverrideExpiresAt: Date } }) => ({
      capOverrideUsd: data.capOverrideUsd,
      capOverrideExpiresAt: data.capOverrideExpiresAt,
    }));

    const res = await POST(makeReq({ extraUsd: 10 }), makeCtx("p1"));
    const body = await res.json();

    // cycle end should be ~25 days in the future (30d cycle - 5d elapsed)
    const cycleEnd = new Date(body.capOverrideExpiresAt);
    const daysUntil = (cycleEnd.getTime() - Date.now()) / (24 * 60 * 60 * 1_000);
    expect(daysUntil).toBeGreaterThan(24);
    expect(daysUntil).toBeLessThan(26);
  });

  it("rejects invalid extraUsd payload", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", isSuperAdmin: true },
    });
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      createdAt: new Date(),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ extraUsd: -5 }), makeCtx("p1"));
    expect(res.status).toBe(400);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });
});
