import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { encodeCursor } from "@/lib/api/helpers";

// The runs list (GET /api/projects/[id]/runs) uses keyset cursor pagination.
// These tests mock prisma to assert the handler: (1) returns { data, nextCursor,
// hasMore } instead of a `pagination` block, (2) computes hasMore from a take:limit+1
// fetch with no count(*) (the count mock is intentionally absent — calling it throws),
// (3) decodes an inbound cursor into the (createdAt,id) keyset WHERE.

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
const mockAuditRunFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findFirst: (...a: unknown[]) => mockProjectFindFirst(...a) },
    auditRun: {
      findMany: (...a: unknown[]) => mockAuditRunFindMany(...a),
      // No `count` — a cursor list must never call it. If the handler does, this throws.
    },
  },
}));

import { GET } from "@/app/api/projects/[id]/runs/route";

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

function makeRow(i: number) {
  return {
    id: `run-${i}`,
    slug: `2026-06-2${i}`,
    runNumber: i,
    status: "COMPLETED",
    engine: "claude_api",
    triggeredBy: "manual",
    createdAt: new Date(`2026-06-${10 + i}T12:00:00.000Z`),
    completedAt: new Date(`2026-06-${10 + i}T12:30:00.000Z`),
    phasePlan: null,
    results: [],
    _count: { results: 3 },
  };
}

describe("GET /api/projects/[id]/runs — cursor pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockProjectFindFirst.mockResolvedValue({ id: "proj-1", userId: "user-1" });
  });

  it("returns nextCursor + hasMore=true when a limit+1-th row is fetched, and never calls count", async () => {
    // limit defaults to 20; return 21 rows so the extra one signals hasMore.
    const rows = Array.from({ length: 21 }, (_, i) => makeRow(i));
    mockAuditRunFindMany.mockResolvedValue(rows);

    const req = new NextRequest("http://localhost/api/projects/proj-1/runs");
    const res = await GET(req, ctx("proj-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toHaveLength(20);
    expect(body.hasMore).toBe(true);
    expect(body.nextCursor).toBe(encodeCursor(rows[19]));
    expect(body.pagination).toBeUndefined();

    // Assert the query shape: take limit+1, keyset orderBy, no count.
    const arg = mockAuditRunFindMany.mock.calls[0][0];
    expect(arg.take).toBe(21);
    expect(arg.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
  });

  it("returns hasMore=false and nextCursor=null on the last page", async () => {
    mockAuditRunFindMany.mockResolvedValue([makeRow(0), makeRow(1)]);

    const req = new NextRequest("http://localhost/api/projects/proj-1/runs?limit=20");
    const res = await GET(req, ctx("proj-1"));
    const body = await res.json();

    expect(body.data).toHaveLength(2);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });

  it("decodes an inbound cursor into a (createdAt,id) keyset WHERE", async () => {
    mockAuditRunFindMany.mockResolvedValue([]);
    const cursor = encodeCursor({ createdAt: new Date("2026-06-20T12:00:00.000Z"), id: "run-9" });

    const req = new NextRequest(`http://localhost/api/projects/proj-1/runs?cursor=${cursor}&limit=5`);
    await GET(req, ctx("proj-1"));

    const where = mockAuditRunFindMany.mock.calls[0][0].where;
    expect(where.projectId).toBe("proj-1");
    expect(where.deletedAt).toBeNull();
    expect(where.OR).toEqual([
      { createdAt: { lt: new Date("2026-06-20T12:00:00.000Z") } },
      { createdAt: new Date("2026-06-20T12:00:00.000Z"), id: { lt: "run-9" } },
    ]);
    expect(mockAuditRunFindMany.mock.calls[0][0].take).toBe(6);
  });
});
