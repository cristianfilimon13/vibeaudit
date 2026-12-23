import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Run-scoped routes must scope the run lookup to a
// LIVE parent project (`project: { deletedAt: null }`), so a run whose project was
// soft-deleted is no longer queryable and returns 404 — closing the multi-tenant
// leak where deleted projects' runs/findings stayed readable.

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
    auditRun: { findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a) },
    finding: {
      findMany: (...a: unknown[]) => mockFindingFindMany(...a),
      count: (...a: unknown[]) => mockFindingCount(...a),
    },
  },
}));

import { GET as STATUS } from "@/app/api/runs/[id]/status/route";
import { GET as FINDINGS } from "@/app/api/runs/[id]/findings/route";

const makeReq = (path: string) => new NextRequest(`http://localhost${path}`);
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

/** Assert the run lookup `where` scoped the parent project to live rows. */
function expectParentProjectFilter() {
  const where = mockAuditRunFindFirst.mock.calls.at(-1)?.[0]?.where as {
    project?: { deletedAt?: null };
  };
  expect(where?.project?.deletedAt).toBeNull();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockFindingFindMany.mockResolvedValue([]);
  mockFindingCount.mockResolvedValue(0);
});

describe("run-scoped routes exclude soft-deleted projects", () => {
  describe("GET /api/runs/[id]/status", () => {
    it("scopes the lookup to a live parent project", async () => {
      mockAuditRunFindFirst.mockResolvedValue({
        id: "run-1",
        status: "RUNNING",
        retryCount: 0,
        overallGrade: null,
        overallGradeRefined: null,
        phasePlan: null,
        errorMessage: null,
        startedAt: null,
        completedAt: null,
        results: [],
        _count: { results: 0 },
      });
      const res = await STATUS(makeReq("/api/runs/run-1/status"), makeCtx("run-1"));
      expect(res.status).toBe(200);
      expectParentProjectFilter();
    });

    it("returns 404 when the run's project is soft-deleted (lookup excludes it)", async () => {
      // The deletedAt-scoped where matches nothing → the route sees no run.
      mockAuditRunFindFirst.mockResolvedValue(null);
      const res = await STATUS(makeReq("/api/runs/run-1/status"), makeCtx("run-1"));
      expect(res.status).toBe(404);
      expectParentProjectFilter();
    });
  });

  describe("GET /api/runs/[id]/findings", () => {
    it("scopes the lookup to a live parent project and excludes soft-deleted findings", async () => {
      mockAuditRunFindFirst.mockResolvedValue({ id: "run-1", results: [] });
      const res = await FINDINGS(
        makeReq("/api/runs/run-1/findings"),
        makeCtx("run-1")
      );
      expect(res.status).toBe(200);
      expectParentProjectFilter();
      // Findings query itself must drop soft-deleted rows.
      const findingWhere = mockFindingFindMany.mock.calls.at(-1)?.[0]?.where as {
        deletedAt?: null;
      };
      expect(findingWhere?.deletedAt).toBeNull();
    });

    it("returns 404 when the run's project is soft-deleted", async () => {
      mockAuditRunFindFirst.mockResolvedValue(null);
      const res = await FINDINGS(
        makeReq("/api/runs/run-1/findings"),
        makeCtx("run-1")
      );
      expect(res.status).toBe(404);
      expectParentProjectFilter();
      expect(mockFindingFindMany).not.toHaveBeenCalled();
    });
  });
});
