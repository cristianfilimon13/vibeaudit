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

const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
    },
    finding: {
      findMany: (...a: unknown[]) => mockFindingFindMany(...a),
      count: (...a: unknown[]) => mockFindingCount(...a),
    },
  },
}));

import { GET } from "@/app/api/runs/[id]/findings/route";

const mockSession = { user: { id: "user-1", isSuperAdmin: false } };
const result = (id: string, domain: string, day: number) => ({
  id,
  createdAt: new Date(Date.UTC(2026, 10, day)),
  auditPrompt: { domain },
});
const mockRun = {
  id: "run-1",
  projectId: "proj-1",
  results: [result("res-security", "SECURITY", 1), result("res-logging", "LOGGING", 1)],
};
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (url = "http://localhost/api/runs/run-1/findings") =>
  new NextRequest(url);

const mockFindings = [
  {
    id: "f1",
    severity: "HIGH",
    status: "OPEN",
    source: "LLM",
    title: "SQL injection",
    auditResult: { auditPrompt: { domain: "SECURITY", name: "Security" } },
    acceptedRiskId: null,
    acceptedRisk: null,
    markMovedFrom: null,
    analyzerRun: null,
  },
  {
    id: "f2",
    severity: "MEDIUM",
    status: "ACCEPTED_RISK",
    source: "STATIC_ANALYZER",
    title: "Weak logging",
    auditResult: { auditPrompt: { domain: "LOGGING", name: "Logging" } },
    acceptedRiskId: "risk-1",
    acceptedRisk: { arId: "AR-001", title: "Known logging gap" },
    markMovedFrom: null,
    analyzerRun: {
      analyzerId: "ci-gates.readonly",
      analyzerVersion: "1",
      status: "COMPLETED",
    },
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(mockSession);
  mockAuditRunFindFirst.mockResolvedValue(mockRun);
  mockFindingFindMany.mockResolvedValue(mockFindings);
  mockFindingCount.mockResolvedValue(2);
});

describe("GET /api/runs/[id]/findings", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await GET(makeReq(), makeCtx("run-1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when run not found or not owned", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    const res = await GET(makeReq(), makeCtx("run-1"));
    expect(res.status).toBe(404);
  });

  it("scopes run lookup to session user", async () => {
    await GET(makeReq(), makeCtx("run-1"));

    const findCall = mockAuditRunFindFirst.mock.calls[0][0];
    expect(findCall.where).toMatchObject({
      id: "run-1",
      project: { userId: "user-1" },
      deletedAt: null,
    });
  });

  it("returns findings list with pagination", async () => {
    const res = await GET(makeReq(), makeCtx("run-1"));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data).toHaveLength(2);
    expect(body.pagination).toMatchObject({
      page: 1,
      total: 2,
    });
  });

  // The report shows the newest result of a domain. Without this scope, the
  // findings of a replaced result fill pages and hide the ones that count.
  it.each([
    ["the whole run", "", ["res-security-new", "res-logging"]],
    ["one domain", "?domain=SECURITY", ["res-security-new"]],
    ["a domain with no result", "?domain=DEVOPS", []],
  ])("lists and counts only the newest result per domain: %s", async (_label, query, expected) => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...mockRun,
      results: [result("res-security-new", "SECURITY", 2), ...mockRun.results],
    });

    await GET(makeReq(`http://localhost/api/runs/run-1/findings${query}`), makeCtx("run-1"));

    for (const mock of [mockFindingFindMany, mockFindingCount]) {
      const { where } = mock.mock.calls[0][0];
      expect(where.auditResultId).toEqual({ in: expected });
      expect(where).toMatchObject({ deletedAt: null, visibleInReport: true });
    }
    // Live results only: a retired one is never the newest.
    expect(mockAuditRunFindFirst.mock.calls[0][0].include.results.where).toEqual({ deletedAt: null });
  });

  it("includes acceptedRisk in findings response", async () => {
    const res = await GET(makeReq(), makeCtx("run-1"));
    expect(res.status).toBe(200);

    const body = await res.json();
    const linkedFinding = body.data.find((f: { id: string }) => f.id === "f2");
    expect(linkedFinding.acceptedRisk).toMatchObject({
      arId: "AR-001",
      title: "Known logging gap",
    });
  });

  it.each([false, true])("serializes only valid mark origins with includeHidden=%s", async (includeHidden) => {
    const createdAt = new Date("2026-11-25T00:00:00.000Z");
    const origin = {
      id: "previous-finding",
      title: "Missing audit logs",
      status: "ACCEPTED_RISK",
      acceptedRiskId: "risk-1",
      auditResult: { createdAt },
    };
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: includeHidden } });
    mockFindingFindMany.mockResolvedValue([
      mockFindings[0],
      { ...mockFindings[1], markMovedFrom: origin },
      { ...mockFindings[1], id: "f3", acceptedRiskId: "risk-2", markMovedFrom: origin },
    ]);
    mockFindingCount.mockResolvedValue(3);
    const url = `http://localhost/api/runs/run-1/findings?includeHidden=${includeHidden ? 1 : 0}`;

    const res = await GET(makeReq(url), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.omit).toEqual({ markMovedFromId: true });
    expect(findManyCall.include.markMovedFrom).toEqual({
      select: {
        id: true,
        title: true,
        status: true,
        acceptedRiskId: true,
        auditResult: { select: { createdAt: true } },
      },
    });
    const body = await res.json();
    expect(body.data.map((finding: { markMovedFrom: unknown }) => finding.markMovedFrom)).toEqual([
      null,
      { id: origin.id, title: origin.title, status: origin.status, resultCreatedAt: createdAt.toISOString() },
      null,
    ]);
  });

  it("filters deleted acceptedRisk records via deletedAt: null", async () => {
    await GET(makeReq(), makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    const acceptedRiskInclude = findManyCall.include?.acceptedRisk;
    expect(acceptedRiskInclude).toBeDefined();
    expect(acceptedRiskInclude.where).toMatchObject({ deletedAt: null });
  });

  it("filters by severity query param", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?severity=HIGH"
    );
    mockFindingFindMany.mockResolvedValue([mockFindings[0]]);
    mockFindingCount.mockResolvedValue(1);

    const res = await GET(req, makeCtx("run-1"));
    expect(res.status).toBe(200);

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).toMatchObject({ severity: "HIGH" });
  });

  it("filters by status query param", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?status=ACCEPTED_RISK"
    );
    await GET(req, makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).toMatchObject({ status: "ACCEPTED_RISK" });
  });

  it("filters by source query param and includes analyzer metadata", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?source=STATIC_ANALYZER"
    );
    mockFindingFindMany.mockResolvedValue([mockFindings[1]]);
    mockFindingCount.mockResolvedValue(1);

    const res = await GET(req, makeCtx("run-1"));
    expect(res.status).toBe(200);

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).toMatchObject({ source: "STATIC_ANALYZER" });
    expect(findManyCall.include.analyzerRun.select).toMatchObject({
      analyzerId: true,
      analyzerVersion: true,
    });

    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      source: "STATIC_ANALYZER",
      analyzerRun: { analyzerId: "ci-gates.readonly" },
    });
  });

  it("ignores invalid severity filter", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?severity=INVALID"
    );
    await GET(req, makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).not.toHaveProperty("severity");
  });

  it("ignores invalid status filter", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?status=BOGUS"
    );
    await GET(req, makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).not.toHaveProperty("status");
  });

  it("accepts FIXED status filter", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?status=FIXED"
    );
    await GET(req, makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where.status).toBe("FIXED");
  });

  it("accepts the CHECKLIST source filter", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?source=CHECKLIST"
    );
    const res = await GET(req, makeCtx("run-1"));

    expect(res.status).toBe(200);
    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).toMatchObject({ source: "CHECKLIST" });
  });

  it("returns 400 for invalid source filter", async () => {
    const req = new NextRequest(
      "http://localhost/api/runs/run-1/findings?source=BOGUS"
    );
    const res = await GET(req, makeCtx("run-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Invalid source filter");
    expect(mockFindingFindMany).not.toHaveBeenCalled();
    expect(mockFindingCount).not.toHaveBeenCalled();
  });

  it("returns hidden findings with refinement metadata for super-admins", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", isSuperAdmin: true },
    });
    mockFindingFindMany.mockResolvedValue([
      {
        ...mockFindings[0],
        visibleInReport: false,
        qualityStatus: "CONTRADICTED",
        qualityReasons: ["evidence.missing_file"],
        reviewerVerdict: "CONTRADICTED",
        reviewerReason: "File does not exist",
        reviewerCitation: "src/api.ts",
      },
    ]);
    mockFindingCount.mockResolvedValue(1);

    const res = await GET(
      makeReq("http://localhost/api/runs/run-1/findings?includeHidden=1"),
      makeCtx("run-1")
    );

    expect(res.status).toBe(200);
    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).not.toHaveProperty("visibleInReport");

    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      qualityStatus: "CONTRADICTED",
      reviewerVerdict: "CONTRADICTED",
      reviewerReason: "File does not exist",
      reviewerCitation: "src/api.ts",
    });
  });

  it("surfaces a derived recheck field from sourceMetadata.recheck", async () => {
    const recheck = {
      verdict: "FIXED",
      evidence: { file: "src/app/api/runs/route.ts", line: 42, quote: "isAllowedHost(host)" },
      reasoning: "Host is now validated against the allow-list.",
      note: false,
      at: "2026-06-13T10:00:00.000Z",
      trigger: "manual_recheck",
    };
    mockFindingFindMany.mockResolvedValue([
      {
        ...mockFindings[0],
        status: "FIXED",
        sourceMetadata: { redactedFields: { description: "[REDACTED]" }, recheck },
      },
    ]);
    mockFindingCount.mockResolvedValue(1);

    const res = await GET(makeReq(), makeCtx("run-1"));
    expect(res.status).toBe(200);

    const body = await res.json();
    // Client gets a clean derived object — it never parses sourceMetadata itself.
    expect(body.data[0].recheck).toEqual(recheck);
  });

  it("returns recheck: null for findings that were never re-checked", async () => {
    mockFindingFindMany.mockResolvedValue([{ ...mockFindings[0], sourceMetadata: null }]);
    mockFindingCount.mockResolvedValue(1);

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();
    expect(body.data[0].recheck).toBeNull();
  });

  it("ignores includeHidden for non-admin users", async () => {
    const res = await GET(
      makeReq("http://localhost/api/runs/run-1/findings?includeHidden=1"),
      makeCtx("run-1")
    );

    expect(res.status).toBe(200);
    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).toMatchObject({ visibleInReport: true });

    const body = await res.json();
    expect(body.data[0].qualityStatus).toBeUndefined();
    expect(body.data[0].reviewerVerdict).toBeUndefined();
  });
});
