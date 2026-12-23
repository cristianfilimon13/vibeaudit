import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
    finding: {
      findMany: (...args: unknown[]) => mockFindingFindMany(...args),
      count: (...args: unknown[]) => mockFindingCount(...args),
    },
  },
}));

import { GET } from "@/app/api/admin/audit-runs/[id]/refinement/route";

describe("GET /api/admin/audit-runs/[id]/refinement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1",
      refinementRun: { status: "PARTIAL_FAILED", reviewerCallsCount: 3 },
    });
    mockFindingFindMany.mockResolvedValue([
      {
        id: "finding-1",
        qualityStatus: "WEAK_EVIDENCE",
        qualityReasons: ["evidence.no_signal"],
        reviewerVerdict: "UNCERTAIN",
        reviewerReason: "citation mismatch",
        reviewerCitation: "src/app.ts",
        sourceMetadata: { evidenceChecks: ["path_exists"] },
        auditResult: { auditPrompt: { domain: "SECURITY", name: "Security" } },
      },
    ]);
    mockFindingCount.mockResolvedValue(1);
  });

  it("requires super-admin access", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", isSuperAdmin: false },
    });

    const res = await GET(
      new NextRequest("http://localhost/api/admin/audit-runs/run-1/refinement"),
      { params: Promise.resolve({ id: "run-1" }) }
    );

    expect(res.status).toBe(403);
  });

  it("returns paginated telemetry findings for super-admins", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", isSuperAdmin: true },
    });

    const res = await GET(
      new NextRequest("http://localhost/api/admin/audit-runs/run-1/refinement?page=1&limit=50"),
      { params: Promise.resolve({ id: "run-1" }) }
    );

    expect(res.status).toBe(200);
    expect(mockFindingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { deletedAt: null, auditResult: { auditRunId: "run-1" } },
        take: 50,
      })
    );

    const body = await res.json();
    expect(body.refinementRun).toMatchObject({ status: "PARTIAL_FAILED" });
    expect(body.findings[0]).toMatchObject({
      domain: "SECURITY",
      qualityStatus: "WEAK_EVIDENCE",
      reviewerVerdict: "UNCERTAIN",
    });
    expect(body.pagination).toMatchObject({
      page: 1,
      limit: 50,
      total: 1,
      totalPages: 1,
    });
  });
});
