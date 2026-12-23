import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /api/runs/[id]/export/severity-counts: the severity counts of the set
// the export lists. The download dialog shows them and disables a severity
// with 0 findings.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
  },
}));

import { GET } from "@/app/api/runs/[id]/export/severity-counts/route";

const makeContext = (id = "run-1") => ({ params: Promise.resolve({ id }) });

function makeRequest(query = "") {
  return new NextRequest(`http://localhost/api/runs/run-1/export/severity-counts${query}`);
}

function resultRow(domain: string, createdAt = "2026-05-27T09:00:00.000Z") {
  return {
    id: `result-${domain}-${createdAt}`,
    createdAt: new Date(createdAt),
    auditPrompt: { domain },
  };
}

function makeRun(refinementStatus = "COMPLETED") {
  return {
    refinementRun: { status: refinementStatus },
    results: [
      {
        ...resultRow("SECURITY"),
        findings: [
          { severity: "CRITICAL", visibleInReport: true },
          { severity: "HIGH", visibleInReport: true },
          { severity: "HIGH", visibleInReport: true },
          { severity: "LOW", visibleInReport: false },
        ],
      },
      {
        ...resultRow("TESTING"),
        findings: [{ severity: "INFO", visibleInReport: true }],
      },
    ],
  };
}

describe("GET /api/runs/[id]/export/severity-counts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAuditRunFindFirst.mockResolvedValue(makeRun());
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeRequest(), makeContext());

    expect(res.status).toBe(401);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("scopes the run to the user and to a completed, live run", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await GET(makeRequest(), makeContext());

    expect(res.status).toBe(404);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "run-1",
          status: "COMPLETED",
          project: { userId: "user-1", deletedAt: null },
          deletedAt: null,
        },
      }),
    );
  });

  it("counts the visible findings by severity", async () => {
    const res = await GET(makeRequest(), makeContext());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      counts: { CRITICAL: 1, HIGH: 2, MEDIUM: 0, LOW: 0, INFO: 1 },
    });
  });

  it("counts at the reviewed severity, like the severity mix and the filter chips", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      refinementRun: { status: "COMPLETED" },
      results: [
        {
          ...resultRow("SECURITY"),
          findings: [
            { severity: "HIGH", reviewedSeverity: "MEDIUM", visibleInReport: true },
            { severity: "HIGH", reviewedSeverity: null, visibleInReport: true },
          ],
        },
      ],
    });

    const res = await GET(makeRequest(), makeContext());

    expect(await res.json()).toEqual({
      counts: { CRITICAL: 0, HIGH: 1, MEDIUM: 1, LOW: 0, INFO: 0 },
    });
    const args = mockAuditRunFindFirst.mock.calls[0][0] as {
      select: { results: { select: { findings: { select: Record<string, boolean> } } } };
    };
    expect(args.select.results.select.findings.select).toMatchObject({
      severity: true,
      reviewedSeverity: true,
    });
  });

  it("counts the hidden findings too when refinement failed, like the export", async () => {
    mockAuditRunFindFirst.mockResolvedValue(makeRun("FAILED"));

    const res = await GET(makeRequest(), makeContext());

    expect(await res.json()).toEqual({
      counts: { CRITICAL: 1, HIGH: 2, MEDIUM: 0, LOW: 1, INFO: 1 },
    });
  });

  it("counts only the newest of two live results of one domain, like the export", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      refinementRun: { status: "COMPLETED" },
      results: [
        {
          ...resultRow("SECURITY", "2026-05-27T09:00:00.000Z"),
          findings: [{ severity: "CRITICAL", visibleInReport: true }],
        },
        {
          ...resultRow("SECURITY", "2026-05-28T09:00:00.000Z"),
          findings: [{ severity: "LOW", visibleInReport: true }],
        },
      ],
    });

    const res = await GET(makeRequest(), makeContext());

    expect(await res.json()).toEqual({
      counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1, INFO: 0 },
    });
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          results: expect.objectContaining({
            select: expect.objectContaining({
              id: true,
              createdAt: true,
              auditPrompt: { select: { domain: true } },
            }),
          }),
        }),
      }),
    );
  });

  it("with ?domain=, counts only that domain's results", async () => {
    const res = await GET(makeRequest("?domain=SECURITY"), makeContext());

    expect(res.status).toBe(200);
    const args = mockAuditRunFindFirst.mock.calls[0][0] as {
      select: { results: { where: unknown } };
    };
    expect(args.select.results.where).toEqual({
      deletedAt: null,
      auditPrompt: { domain: "SECURITY" },
    });
  });

  it("without ?domain=, counts every live result", async () => {
    await GET(makeRequest(), makeContext());

    const args = mockAuditRunFindFirst.mock.calls[0][0] as {
      select: { results: { where: unknown } };
    };
    expect(args.select.results.where).toEqual({ deletedAt: null });
  });

  it("returns 400 for an unknown domain", async () => {
    const res = await GET(makeRequest("?domain=NOPE"), makeContext());

    expect(res.status).toBe(400);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });
});
