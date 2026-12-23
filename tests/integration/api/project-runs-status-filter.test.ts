import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// [Bug] Compare audits stays clickable with fewer than two completed runs —
// review round 1. The compare picker read the first 20 runs of every status and
// kept the COMPLETED ones, so 20 recent FAILED runs hid the older COMPLETED runs.
// The runs list now takes a `status` filter, and the picker asks for COMPLETED.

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
    auditRun: { findMany: (...a: unknown[]) => mockAuditRunFindMany(...a) },
  },
}));

import { GET } from "@/app/api/projects/[id]/runs/route";

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

describe("GET /api/projects/[id]/runs — status filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockProjectFindFirst.mockResolvedValue({ id: "proj-1", userId: "user-1" });
    mockAuditRunFindMany.mockResolvedValue([]);
  });

  it("filters the runs by status in the query", async () => {
    const req = new NextRequest("http://localhost/api/projects/proj-1/runs?status=COMPLETED&limit=20");
    const res = await GET(req, ctx("proj-1"));

    expect(res.status).toBe(200);
    const arg = mockAuditRunFindMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({ projectId: "proj-1", deletedAt: null, status: "COMPLETED" });
  });

  it("lists every status when no status is given", async () => {
    const req = new NextRequest("http://localhost/api/projects/proj-1/runs?limit=20");
    await GET(req, ctx("proj-1"));

    const arg = mockAuditRunFindMany.mock.calls[0][0];
    expect(arg.where).not.toHaveProperty("status");
  });

  it("rejects a status that is not a run status", async () => {
    const req = new NextRequest("http://localhost/api/projects/proj-1/runs?status=DONE");
    const res = await GET(req, ctx("proj-1"));

    expect(res.status).toBe(400);
    expect(mockAuditRunFindMany).not.toHaveBeenCalled();
  });
});
