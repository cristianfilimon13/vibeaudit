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

import { PUT } from "@/app/api/projects/[id]/usage/cap/route";

const session = { user: { id: "user-1" } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object) =>
  new NextRequest("http://localhost/api/projects/p1/usage/cap", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue({ id: "p1" });
  mockProjectUpdate.mockImplementation(
    async ({
      data,
    }: {
      data: { monthlyUsdCap: number | null; capAlertThreshold: number };
    }) => ({
      id: "p1",
      monthlyUsdCap:
        data.monthlyUsdCap === null
          ? null
          : new Prisma.Decimal(data.monthlyUsdCap),
      capAlertThreshold: data.capAlertThreshold,
    })
  );
});

describe("PUT /api/projects/[id]/usage/cap — auth", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await PUT(
      makeReq({ monthlyUsdCap: 20, capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(401);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 404 when project not owned by user (other user's project)", async () => {
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await PUT(
      makeReq({ monthlyUsdCap: 20, capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(404);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("scopes findFirst to current userId", async () => {
    await PUT(
      makeReq({ monthlyUsdCap: 20, capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    const where = mockProjectFindFirst.mock.calls[0][0].where;
    expect(where.userId).toBe("user-1");
    expect(where.deletedAt).toBeNull();
  });
});

describe("PUT /api/projects/[id]/usage/cap — validation", () => {
  it("returns 400 on negative cap", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: -5, capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 400 on cap > 100000", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: 100_001, capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 on threshold < 0", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: 20, capAlertThreshold: -1 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 on threshold > 100", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: 20, capAlertThreshold: 101 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 on non-integer threshold", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: 20, capAlertThreshold: 50.5 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 on missing capAlertThreshold", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: 20 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when monthlyUsdCap is undefined (must be null or number)", async () => {
    const res = await PUT(
      makeReq({ capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 on non-JSON body", async () => {
    const req = new NextRequest("http://localhost/api/projects/p1/usage/cap", {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "not-json",
    });
    const res = await PUT(req, makeCtx("p1"));
    expect(res.status).toBe(400);
  });
});

describe("PUT /api/projects/[id]/usage/cap — happy path", () => {
  it("updates cap + threshold and returns serialized payload", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: 50, capAlertThreshold: 75 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.monthlyUsdCap).toBe(50);
    expect(body.capAlertThreshold).toBe(75);
    expect(body).not.toHaveProperty("cycleLabel");
    expect(body).not.toHaveProperty("rollingUsdCap");

    const updateCall = mockProjectUpdate.mock.calls[0][0];
    expect(updateCall.where).toEqual({ id: "p1" });
    expect(updateCall.data).toEqual({
      monthlyUsdCap: 50,
      capAlertThreshold: 75,
    });
  });

  it("accepts null to unset cap (unlimited)", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: null, capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.monthlyUsdCap).toBeNull();
    expect(body).not.toHaveProperty("cycleLabel");
    expect(body).not.toHaveProperty("rollingUsdCap");

    const updateCall = mockProjectUpdate.mock.calls[0][0];
    expect(updateCall.data.monthlyUsdCap).toBeNull();
  });

  it("accepts cap = 0 (zero-spend project)", async () => {
    const res = await PUT(
      makeReq({ monthlyUsdCap: 0, capAlertThreshold: 80 }),
      makeCtx("p1")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.monthlyUsdCap).toBe(0);
  });

  it("accepts threshold at 0 and 100 boundaries", async () => {
    const resLow = await PUT(
      makeReq({ monthlyUsdCap: 10, capAlertThreshold: 0 }),
      makeCtx("p1")
    );
    expect(resLow.status).toBe(200);

    const resHigh = await PUT(
      makeReq({ monthlyUsdCap: 10, capAlertThreshold: 100 }),
      makeCtx("p1")
    );
    expect(resHigh.status).toBe(200);
  });
});
