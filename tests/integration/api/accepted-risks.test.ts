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

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockRiskFindMany = vi.hoisted(() => vi.fn());
const mockRiskFindFirst = vi.hoisted(() => vi.fn());
const mockRiskCreate = vi.hoisted(() => vi.fn());
const mockRiskUpdate = vi.hoisted(() => vi.fn());
const mockFindingUpdateMany = vi.hoisted(() => vi.fn());
// POST allocates arId via allocateArSeq() inside a $transaction; the
// counter increment runs through tx.$queryRaw (UPDATE … RETURNING).
const mockTxQueryRaw = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findFirst: (...a: unknown[]) => mockProjectFindFirst(...a) },
    acceptedRisk: {
      findMany: (...a: unknown[]) => mockRiskFindMany(...a),
      findFirst: (...a: unknown[]) => mockRiskFindFirst(...a),
      create: (...a: unknown[]) => mockRiskCreate(...a),
      update: (...a: unknown[]) => mockRiskUpdate(...a),
    },
    finding: {
      updateMany: (...a: unknown[]) => mockFindingUpdateMany(...a),
    },
    $transaction: (cb: (tx: unknown) => unknown) =>
      cb({
        $queryRaw: (...a: unknown[]) => mockTxQueryRaw(...a),
        acceptedRisk: { create: (...a: unknown[]) => mockRiskCreate(...a) },
      }),
  },
}));

import { GET, POST } from "@/app/api/projects/[id]/accepted-risks/route";
import {
  PATCH,
  DELETE,
} from "@/app/api/projects/[id]/accepted-risks/[arId]/route";

const mockSession = { user: { id: "user-1" } };
const mockProject = { id: "p1", userId: "user-1" };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeArCtx = (id: string, arId: string) => ({
  params: Promise.resolve({ id, arId }),
});
const makeReq = (body?: object) =>
  new NextRequest("http://localhost/api/projects/p1/accepted-risks", {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(mockSession);
  mockProjectFindFirst.mockResolvedValue(mockProject);
  mockRiskUpdate.mockResolvedValue({ id: "risk-1", deletedAt: new Date() });
  mockFindingUpdateMany.mockResolvedValue({ count: 0 });
});

describe("GET /api/projects/[id]/accepted-risks", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await GET(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when project not found", async () => {
    mockProjectFindFirst.mockResolvedValue(null);
    mockRiskFindMany.mockResolvedValue([]);
    const res = await GET(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(404);
  });

  it("returns list of accepted risks", async () => {
    mockRiskFindMany.mockResolvedValue([
      { id: "r1", arId: "AR-001", title: "SQL injection risk" },
    ]);
    const res = await GET(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].arId).toBe("AR-001");
  });
});

describe("POST /api/projects/[id]/accepted-risks", () => {
  it("generates arId as AR-001 for first entry (counter seq 1)", async () => {
    mockTxQueryRaw.mockResolvedValue([{ arSeq: 1 }]);
    mockRiskCreate.mockResolvedValue({ id: "r1", arId: "AR-001" });

    const res = await POST(
      makeReq({ title: "Test risk", domains: ["SECURITY"] }),
      makeCtx("p1")
    );
    expect(res.status).toBe(201);
    const createCall = mockRiskCreate.mock.calls[0][0];
    expect(createCall.data.arId).toBe("AR-001");
  });

  it("formats arId from the allocated counter seq (AR-002)", async () => {
    mockTxQueryRaw.mockResolvedValue([{ arSeq: 2 }]);
    mockRiskCreate.mockResolvedValue({ id: "r2", arId: "AR-002" });

    const res = await POST(
      makeReq({ title: "Second risk", domains: ["ARCHITECTURE"] }),
      makeCtx("p1")
    );
    expect(res.status).toBe(201);
    const createCall = mockRiskCreate.mock.calls[0][0];
    expect(createCall.data.arId).toBe("AR-002");
  });

  it("returns 400 on missing domains", async () => {
    const res = await POST(makeReq({ title: "Risk without domains" }), makeCtx("p1"));
    expect(res.status).toBe(400);
  });

  it("returns 400 on empty title", async () => {
    const res = await POST(
      makeReq({ title: "", domains: ["SECURITY"] }),
      makeCtx("p1")
    );
    expect(res.status).toBe(400);
  });
});

describe("PATCH /api/projects/[id]/accepted-risks/[arId]", () => {
  it("returns 404 when risk not found", async () => {
    mockRiskFindFirst.mockResolvedValue(null);
    const req = new NextRequest(
      "http://localhost/api/projects/p1/accepted-risks/AR-001",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Updated" }),
      }
    );
    const res = await PATCH(req, makeArCtx("p1", "AR-001"));
    expect(res.status).toBe(404);
  });

  it("updates risk fields", async () => {
    mockRiskFindFirst.mockResolvedValue({ id: "r1", arId: "AR-001" });
    mockRiskUpdate.mockResolvedValue({ id: "r1", arId: "AR-001", title: "Updated" });
    const req = new NextRequest(
      "http://localhost/api/projects/p1/accepted-risks/AR-001",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Updated" }),
      }
    );
    const res = await PATCH(req, makeArCtx("p1", "AR-001"));
    expect(res.status).toBe(200);
  });
});

describe("DELETE /api/projects/[id]/accepted-risks/[arId]", () => {
  it("soft-deletes the risk", async () => {
    mockRiskFindFirst.mockResolvedValue({ id: "r1", arId: "AR-001" });
    const req = new NextRequest(
      "http://localhost/api/projects/p1/accepted-risks/AR-001",
      { method: "DELETE" }
    );
    const res = await DELETE(req, makeArCtx("p1", "AR-001"));
    expect(res.status).toBe(200);
    const updateCall = mockRiskUpdate.mock.calls[0][0];
    expect(updateCall.data).toHaveProperty("deletedAt");
  });

  it("returns 404 if risk already deleted", async () => {
    mockRiskFindFirst.mockResolvedValue(null);
    const req = new NextRequest(
      "http://localhost/api/projects/p1/accepted-risks/AR-001",
      { method: "DELETE" }
    );
    const res = await DELETE(req, makeArCtx("p1", "AR-001"));
    expect(res.status).toBe(404);
  });

  it("reopens linked ACCEPTED_RISK findings and clears their mark origin", async () => {
    mockRiskFindFirst.mockResolvedValue({ id: "r1", arId: "AR-001" });
    const req = new NextRequest(
      "http://localhost/api/projects/p1/accepted-risks/AR-001",
      { method: "DELETE" }
    );
    const res = await DELETE(req, makeArCtx("p1", "AR-001"));
    expect(res.status).toBe(200);
    const updateManyCall = mockFindingUpdateMany.mock.calls[0][0];
    expect(updateManyCall.where).toMatchObject({
      acceptedRiskId: "r1",
      status: "ACCEPTED_RISK",
    });
    expect(updateManyCall.data).toMatchObject({
      status: "OPEN",
      acceptedRiskId: null,
      markMovedFromId: null,
    });
  });
});
