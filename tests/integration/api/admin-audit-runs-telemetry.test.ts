import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockApiCall = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: {
    apiCall: (...args: unknown[]) => mockApiCall(...args),
    error: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockGraphIndexRunFindFirst = vi.hoisted(() => vi.fn().mockResolvedValue(null));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
    },
    graphIndexRun: {
      findFirst: (...args: unknown[]) => mockGraphIndexRunFindFirst(...args),
    },
  },
}));

import { GET } from "@/app/api/admin/audit-runs/[id]/telemetry/route";

const makeReq = () =>
  new NextRequest("http://localhost/api/admin/audit-runs/run-1/telemetry");
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

describe("GET /api/admin/audit-runs/[id]/telemetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: true },
    });
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(401);
    expect(mockAuditRunFindUnique).not.toHaveBeenCalled();
  });

  it("returns 403 for non-super-admin users", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: false },
    });

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(403);
    expect(mockAuditRunFindUnique).not.toHaveBeenCalled();
  });

  it("returns 404 when the run does not exist", async () => {
    mockAuditRunFindUnique.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("missing-run"));

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("Audit run not found");
  });

  it("aggregates SDK telemetry and caps selected domain results", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      results: [
        {
          id: "result-1",
          grade: "A",
          durationMs: 1200,
          toolCallsJson: [
            { toolName: "Read", latencyMs: 10, success: true },
            { toolName: "Grep", latencyMs: 25, success: false },
          ],
          turnCount: 2,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 10,
          auditPrompt: { domain: "ARCHITECTURE", name: "Architecture" },
          apiUsage: [
            { costUsd: "0.001000", inputTokens: 60, outputTokens: 20 },
          ],
        },
        {
          id: "result-2",
          grade: "B",
          durationMs: 900,
          toolCallsJson: {
            truncated: true,
            first: [{ toolName: "Read", latencyMs: 20, success: true }],
            last: [{ toolName: "LS", latencyMs: 5, success: true }],
          },
          turnCount: null,
          cacheReadInputTokens: null,
          cacheCreationInputTokens: null,
          auditPrompt: { domain: "SECURITY", name: "Security" },
          apiUsage: [
            { costUsd: "0.002500", inputTokens: 40, outputTokens: 15 },
          ],
        },
      ],
      staticAnalyzerRuns: [
        {
          id: "sar-1",
          analyzerId: "dependencies.readonly",
          analyzerVersion: "1",
          status: "COMPLETED",
          durationMs: 12,
          findingsCreated: 3,
          errorMessage: null,
          summary: { dependencyCount: 8 },
          createdAt: new Date("2026-05-15T00:00:00.000Z"),
          findings: [
            {
              auditResult: {
                auditPrompt: { domain: "DEPENDENCIES" },
              },
            },
            {
              auditResult: {
                auditPrompt: { domain: "DEPENDENCIES" },
              },
            },
            {
              auditResult: {
                auditPrompt: { domain: "SECURITY" },
              },
            },
          ],
        },
      ],
    });

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockAuditRunFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        select: expect.objectContaining({
          results: expect.objectContaining({ take: 100 }),
          staticAnalyzerRuns: expect.any(Object),
        }),
      })
    );
    expect(mockApiCall).toHaveBeenCalledWith("VibeAudit", "audit run telemetry", {
      auditRunId: "run-1",
    });

    const body = await res.json();
    expect(body).toMatchObject({
      runId: "run-1",
      turnCount: 2,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 10,
      totalCostUsd: "0.003500",
      byTool: {
        Read: { count: 2, errors: 0, avgLatencyMs: 15 },
        Grep: { count: 1, errors: 1, avgLatencyMs: 25 },
        LS: { count: 1, errors: 0, avgLatencyMs: 5 },
      },
      staticAnalyzerSummary: {
        totalRuns: 1,
        completed: 1,
        failed: 0,
        skipped: 0,
        findingsCreated: 3,
      },
      analyzerFindingsByDomain: {
        DEPENDENCIES: 2,
        SECURITY: 1,
      },
    });
    expect(body.analyzers).toHaveLength(1);
    expect(body.analyzers[0]).toMatchObject({
      analyzerId: "dependencies.readonly",
      findingsCreated: 3,
    });
    expect(body.cacheHitRate).toBeCloseTo(0.15);
    expect(body.domains).toHaveLength(2);
    expect(body.toolCalls).toHaveLength(4);
    expect(body.graph).toBeNull();
  });

  it("includes graph section when GraphIndexRun exists for the run", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "admin", isSuperAdmin: true } });
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      results: [],
      staticAnalyzerRuns: [],
    });
    mockGraphIndexRunFindFirst.mockResolvedValueOnce({
      id: "gr-1",
      status: "COMPLETED",
      triggeredBy: "ensure-fresh",
      indexedSha: "abc123",
      durationMs: 1200,
      nodeCount: 42,
      edgeCount: 99,
      whyNoteCount: 7,
      coChangePairsCount: 30,
      filesIndexedCount: 50,
      filesSkippedCount: 1,
      errorMessage: null,
      queryGraphCallsJson: [{ action: "find_by_name", latencyMs: 5, success: true }],
      summary: {},
      createdAt: new Date(),
      completedAt: new Date(),
    });

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();
    expect(body.graph).toMatchObject({
      indexRunId: "gr-1",
      status: "COMPLETED",
      nodeCount: 42,
      edgeCount: 99,
    });
    expect(body.graph.queryGraphCalls).toHaveLength(1);
  });
});
