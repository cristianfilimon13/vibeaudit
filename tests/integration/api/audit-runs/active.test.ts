import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockAuditRunFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findMany: (...a: unknown[]) => mockAuditRunFindMany(...a),
    },
  },
}));

import { GET } from "@/app/api/audit-runs/active/route";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /api/audit-runs/active", () => {
  it("returns 401 without session", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET();

    expect(res.status).toBe(401);
    expect(mockAuditRunFindMany).not.toHaveBeenCalled();
  });

  it("scopes query to current user's projects and active statuses", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAuditRunFindMany.mockResolvedValue([]);

    await GET();

    expect(mockAuditRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deletedAt: null,
          status: {
            in: [
              "PREPARING_CLONE",
              "PREPARING_INDEX",
              "PREPARING_PROMPTS",
              "PREPARING_CHECKLIST",
              "PENDING",
              "RUNNING",
              "PARSING",
              "REFINING",
              "RECONCILING",
            ],
          },
          project: { userId: "user-1", deletedAt: null },
        },
        take: 100,
        orderBy: { createdAt: "desc" },
        select: expect.any(Object),
      })
    );
  });

  it("returns { runs: [...] } with flattened projectName", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    const createdAt = new Date("2026-05-27T10:00:00Z");
    mockAuditRunFindMany.mockResolvedValue([
      {
        id: "run-1",
        projectId: "p1",
        status: "RUNNING",
        createdAt,
        project: { name: "Pledgy" },
      },
      {
        id: "run-2",
        projectId: "p2",
        status: "REFINING",
        createdAt,
        project: { name: "Other" },
      },
    ]);

    const res = await GET();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.runs).toHaveLength(2);
    expect(body.runs[0]).toEqual({
      id: "run-1",
      projectId: "p1",
      projectName: "Pledgy",
      status: "RUNNING",
      createdAt: createdAt.toISOString(),
    });
  });

  it("returns empty array when no active runs", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAuditRunFindMany.mockResolvedValue([]);

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.runs).toEqual([]);
  });
});
