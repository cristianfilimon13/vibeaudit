import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AuditDomain, Prisma } from "@/generated/prisma";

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
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockResultCreate = vi.hoisted(() => vi.fn());
const mockResultFindMany = vi.hoisted(() => vi.fn());
const mockCli = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockApiUsageGroupBy = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockAuditPromptFindMany = vi.hoisted(() => vi.fn());
const mockPromptConfigFindMany = vi.hoisted(() => vi.fn());
const mockPromptQueueGetActive = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ getActive: mockPromptQueueGetActive }),
}));

vi.mock("@/lib/audit/backend", () => ({ resolveAuditBackend: async () => ({ engine: "claude_cli" }) }));
vi.mock("@/lib/audit/claude-cli-client", () => ({ sendPromptViaCli: mockCli }));
vi.mock("@/lib/audit/static-analyzers/runner", () => ({
  runStaticAnalyzers: async () => ({ findings: [], diagnostics: [], results: [] }),
}));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: vi.fn() }));
vi.mock("@/lib/github/fetch-project", () => ({ fetchLatestForProject: vi.fn() }));
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => "." }));
vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: async () => null }));
vi.mock("@/lib/env", () => ({ validateEnv: () => ({ AUDIT_GRAPH_INDEXING_ENABLED: false }) }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      findUnique: mockAuditRunFindUnique,
      update: vi.fn(),
      updateMany: async () => ({ count: 1 }),
    },
    acceptedRisk: { findMany: async () => [] },
    auditResult: { findFirst: async () => null, create: mockResultCreate, findMany: mockResultFindMany },
    finding: {
      updateMany: vi.fn(),
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
      count: (...args: unknown[]) => mockFindingCount(...args),
      findMany: (...args: unknown[]) => mockFindingFindMany(...args),
    },
    apiUsage: {
      groupBy: (...args: unknown[]) => mockApiUsageGroupBy(...args),
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
    },
    auditPrompt: {
      findMany: (...args: unknown[]) => mockAuditPromptFindMany(...args),
    },
    projectPromptConfig: {
      findMany: (...args: unknown[]) => mockPromptConfigFindMany(...args),
    },
  },
}));

import { GET } from "@/app/api/runs/[id]/route";
import { runAudit } from "@/lib/audit/runner";

// Active prompts as the route selects them: `{ id, domain }`, in audit order.
function activePromptRows(count: number) {
  return Object.values(AuditDomain)
    .slice(0, count)
    .map((domain) => ({ id: `prompt-${domain}`, domain }));
}

const makeReq = () => new NextRequest("http://localhost/api/runs/run-1");
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", isSuperAdmin: false },
  });
  mockAuditRunFindFirst.mockResolvedValue({
    id: "run-1",
    slug: "2026-06-16",
    status: "COMPLETED",
    engine: "claude_cli",
    keySource: "managed",
    estimatedCostUsd: new Prisma.Decimal("1.10"),
    estimatedCostLowUsd: new Prisma.Decimal("0.80"),
    estimatedCostHighUsd: new Prisma.Decimal("1.40"),
    estimatedTokens: 858_000,
    estimateBasis: "model",
    project: { id: "proj-1", slug: "my-project", name: "Project" },
    overallCleanupEffort: "M",
    gradingModel: "ceiling_v1",
    refinementRun: {
      status: "COMPLETED",
      findingsInput: 5,
      findingsVisible: 4,
      findingsHidden: 1,
    },
    results: [
      {
        id: "result-1",
        grade: "B",
        gradeRefined: "A-",
        cleanupEffort: "S",
        score: 82,
        scoreRefined: 91,
        summary: "Dependencies are mostly healthy, but one package is lagging.",
        markdownRaw: "# Report",
        markdownRefined: "# Refined report",
        refinedSeverityCounts: { hidden: 1 },
        tokensUsed: 100,
        durationMs: 50,
        createdAt: new Date("2026-12-01T02:50:29.215Z"),
        auditPrompt: { domain: "DEPENDENCIES", name: "Dependencies" },
        _count: { findings: 3 },
      },
    ],
    staticAnalyzerRuns: [],
  });
  mockFindingGroupBy
    .mockResolvedValueOnce([
      { auditResultId: "result-1", severity: "HIGH", _count: { _all: 1 } },
      { auditResultId: "result-1", severity: "MEDIUM", _count: { _all: 2 } },
    ])
    .mockResolvedValueOnce([
      { auditResultId: "result-1", source: "LLM", _count: { _all: 1 } },
      {
        auditResultId: "result-1",
        source: "STATIC_ANALYZER",
        _count: { _all: 2 },
      },
    ])
    .mockResolvedValueOnce([
      { auditResultId: "result-1", _count: { _all: 1 } },
    ]);
  mockFindingCount.mockResolvedValue(0);
  // Live-grade active-set query; empty by default (live grade == baseline).
  mockFindingFindMany.mockResolvedValue([]);
  mockApiUsageGroupBy.mockResolvedValue([
    {
      model: "claude-sonnet-4-20250514",
      _sum: {
        costUsd: new Prisma.Decimal("0.97"),
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: null,
        cacheCreationTokens: null,
      },
    },
  ]);
  mockApiUsageAggregate.mockResolvedValue({
    _sum: {
      costUsd: new Prisma.Decimal("0"),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
    _count: { _all: 0 },
  });
  // Live active-prompt count surfaced as expectedDomainCount on the response.
  mockAuditPromptFindMany.mockResolvedValue(activePromptRows(16));
});

describe("GET /api/runs/[id]", () => {
  it("serves a failed domain's public fallback to a USER, even with includeRaw=1", async () => {
    const prompt = { id: "prompt-1", domain: "SECURITY", name: "Security", content: "Check auth", version: 1 };
    mockAuditPromptFindMany.mockResolvedValue([prompt]);
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      status: "PENDING",
      engine: "claude_cli",
      project: {
        id: "proj-1", userId: "user-1", name: "Project", repoType: "filesystem", branch: "main",
        config: { auditPhases: { phases: [["SECURITY"]], detectedAt: "2026-12-01T00:00:00.000Z" } },
      },
    });
    mockCli.mockRejectedValue(new Error("CLI failed at /srv/private/repo sk-test-failed-detail"));
    mockResultCreate.mockResolvedValue({ id: "failed" });
    mockResultFindMany.mockImplementation(async () => [
      {
        grade: null,
        gradeRefined: null,
        findingsCompleteAt: null,
        ...mockResultCreate.mock.calls[0][0].data,
        id: "failed",
        createdAt: new Date("2026-12-01T02:50:29.215Z"),
        auditPrompt: prompt,
      },
    ]);
    await expect(runAudit("run-1", { signal: new AbortController().signal })).rejects.toThrow("1/1 domains failed");
    expect(mockCli).toHaveBeenCalled();

    // Exercise the pre-refinement fallback with the runner's actual stored markdown.
    const run = await mockAuditRunFindFirst();
    mockAuditRunFindFirst.mockResolvedValue({
      ...run,
      results: [
        {
          // The columns the runner leaves unset, as the database returns them.
          grade: null,
          score: null,
          gradeRefined: null,
          findingsCompleteAt: null,
          ...mockResultCreate.mock.calls[0][0].data,
          id: "failed",
          createdAt: new Date("2026-12-01T02:50:29.215Z"),
          auditPrompt: prompt,
          markdownRefined: null,
        },
        ...run.results,
      ],
    });
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER", isSuperAdmin: false } });
    const res = await GET(new NextRequest("http://localhost/api/runs/run-1?includeRaw=1"), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toMatch(/\/srv\/private|sk-test-failed-detail/);
    expect(body.results[0].markdownRaw).toContain("Domain audit failed. The details are in the server log (run run-1).");
    expect(body.results[0]).toMatchObject({
      domainFailed: true,
      failureReason: "Domain audit failed. The details are in the server log (run run-1).",
      grade: null,
      score: null,
    });
    expect(body.results[1].markdownRaw).toBe("# Refined report");
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(401);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  describe("domains without a finished audit", () => {
    const reason = "Domain audit failed. The details are in the server log (run run-1).";
    const placeholder = `# SECURITY Audit Failed\n\nError: ${reason}`;

    // A failed SECURITY result that refinement graded from its static findings.
    async function runWithResults(results: Record<string, unknown>[], run: Record<string, unknown> = {}) {
      const base = await mockAuditRunFindFirst();
      const failed = {
        ...base.results[0],
        grade: null,
        gradeRefined: "A",
        score: 90,
        scoreRefined: 95,
        cleanupEffort: "XS",
        findingsCompleteAt: null,
        markdownRaw: placeholder,
        markdownRefined: null,
      };
      mockAuditRunFindFirst.mockResolvedValue({
        ...base,
        status: "COMPLETED",
        ...run,
        results: results.map((result) => ({ ...failed, ...result })),
      });
    }

    const prompt = (domain: AuditDomain) => ({ domain, name: domain });

    it("marks a result failed by its missing grade and completion mark, not by its text", async () => {
      await runWithResults([
        { id: "failed", auditPrompt: prompt("SECURITY") },
        { id: "graded", auditPrompt: prompt("ARCHITECTURE"), grade: "B" },
        {
          id: "certified-quote",
          auditPrompt: prompt("PERFORMANCE"),
          findingsCompleteAt: new Date(),
          markdownRaw: placeholder.replace("SECURITY", "PERFORMANCE"),
        },
        { id: "no-reason", auditPrompt: prompt("TESTING"), markdownRaw: "The model stopped." },
      ]);

      const res = await GET(makeReq(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      const { results, coverage } = await res.json();
      expect(
        results.map((r: { id: string; domainFailed: boolean; failureReason: string | null; grade: string | null; score: number | null }) =>
          [r.id, r.domainFailed, r.failureReason, r.grade, r.score])
      ).toEqual([
        ["failed", true, reason, null, null],
        ["graded", false, null, "A", 95],
        ["certified-quote", false, null, "A", 95],
        ["no-reason", true, null, null, null],
      ]);
      expect(results[0]).toMatchObject({ gradeRefined: null, scoreRefined: null, cleanupEffort: null });
      expect(results[0]).not.toHaveProperty("findingsCompleteAt");
      expect(coverage).toEqual({
        basis: "rows",
        planned: 4,
        evaluated: 2,
        notEvaluated: [
          { domain: "SECURITY", outcome: "FAILED" },
          { domain: "TESTING", outcome: "FAILED" },
        ],
        complete: false,
      });
      expect(mockAuditRunFindFirst.mock.calls.at(-1)?.[0].include.results.select.findingsCompleteAt).toBe(true);
    });

    it.each([false, true])(
      "hides the raw error that an older run stored on a failed domain (super admin with includeRaw: %s)",
      async (isSuperAdmin) => {
        mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin } });
        mockApiUsageGroupBy.mockResolvedValue([]);
        const legacy =
          "# SECURITY Audit Failed\n\nError: ENOENT: open '/srv/private/demo/a.ts' (key sk-test-legacy)";
        await runWithResults([
          {
            id: "failed",
            auditPrompt: prompt("SECURITY"),
            markdownRaw: legacy,
            markdownRefined: legacy,
            refinedSeverityCounts: { LOW: 1, hidden: 0 },
          },
        ]);

        const res = await GET(
          new NextRequest("http://localhost/api/runs/run-1?includeRaw=1"),
          makeCtx("run-1")
        );

        const body = await res.json();
        expect(JSON.stringify(body)).not.toMatch(/\/srv\/private|sk-test-legacy|ENOENT/);
        expect(body.results[0]).toMatchObject({
          domainFailed: true,
          failureReason: null,
          markdownRaw:
            "# SECURITY Audit Failed\n\nError: The audit of this domain did not finish.",
          refinedSeverityCounts: null,
        });
      }
    );

    it("keeps the grade and score of a failed domain null for an admin with includeRaw=1", async () => {
      mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: true } });
      mockApiUsageGroupBy.mockResolvedValue([]);
      await runWithResults([
        { id: "failed", auditPrompt: prompt("SECURITY") },
        { id: "graded", auditPrompt: prompt("ARCHITECTURE"), grade: "B" },
      ]);

      const res = await GET(new NextRequest("http://localhost/api/runs/run-1?includeRaw=1"), makeCtx("run-1"));

      const { results } = await res.json();
      expect(results[0]).toMatchObject({ domainFailed: true, grade: null, score: null });
      expect(results[1]).toMatchObject({ domainFailed: false, grade: "B", score: 90 });
    });

    it("returns no overall grade for an older partial run that stored one", async () => {
      await runWithResults(
        [{ id: "graded", auditPrompt: prompt("SECURITY"), grade: "A" }],
        {
          phasePlan: [["SECURITY"], ["TESTING"]],
          overallGrade: "B",
          overallGradeRefined: "A",
          overallCleanupEffort: "XS",
        }
      );

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body).toMatchObject({
        overallGrade: null,
        overallGradeRefined: null,
        overallCleanupEffort: null,
        baselineGrade: null,
      });
      expect(body.liveGrade.overall).toMatchObject({ grade: null, score: null, cleanupEffort: null });
    });

    it("returns the frozen grades of a run whose every domain was audited", async () => {
      await runWithResults(
        [
          { id: "r1", auditPrompt: prompt("SECURITY"), grade: "A" },
          { id: "r2", auditPrompt: prompt("TESTING"), findingsCompleteAt: new Date() },
        ],
        {
          phasePlan: [["SECURITY"], ["TESTING"]],
          overallGrade: "B",
          overallGradeRefined: "A",
          overallCleanupEffort: "XS",
        }
      );

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body).toMatchObject({
        overallGrade: "A",
        overallGradeRefined: "A",
        overallCleanupEffort: "XS",
        baselineGrade: "A",
        coverage: { complete: true },
      });
    });

    it("returns only the newest result of a domain, and still counts the cost of every row", async () => {
      await runWithResults([
        {
          id: "replaced",
          auditPrompt: prompt("SECURITY"),
          grade: "E",
          durationMs: 40,
          createdAt: new Date("2026-12-01T02:00:00.000Z"),
        },
        {
          id: "newest",
          auditPrompt: prompt("SECURITY"),
          grade: "B",
          durationMs: 60,
          createdAt: new Date("2026-12-02T02:00:00.000Z"),
        },
      ]);
      // The replaced result still has a finding: it must not reach the grade.
      mockFindingGroupBy.mockResolvedValue([
        { auditResultId: "replaced", severity: "CRITICAL", reviewedSeverity: null, _count: { _all: 1 } },
      ]);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.results.map((r: { id: string }) => r.id)).toEqual(["newest"]);
      expect(Object.keys(body.liveGrade.domains)).toEqual(["newest"]);
      expect(body.liveGrade.overall).toMatchObject({ grade: "A", score: 95 });
      expect(body.coverage).toMatchObject({ planned: 1, evaluated: 1, complete: true });
      expect(body.costSummary).toMatchObject({ durationMs: 100, domainCount: 1 });
    });
  });

  it("returns 404 when run is missing or owned by another user", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(404);
    expect(mockFindingGroupBy).not.toHaveBeenCalled();
  });

  it("counts a finding at the severity that the reviewer gave it", async () => {
    mockFindingGroupBy
      .mockReset()
      .mockResolvedValueOnce([
        { auditResultId: "result-1", severity: "HIGH", reviewedSeverity: null, _count: { _all: 1 } },
        { auditResultId: "result-1", severity: "HIGH", reviewedSeverity: "MEDIUM", _count: { _all: 2 } },
      ])
      .mockResolvedValue([]);

    const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

    expect(body.results[0].severityCounts).toEqual({ CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 0, INFO: 0 });
  });

  it("scopes run lookup to the authenticated user and returns source counts", async () => {
    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "run-1",
          project: { userId: "user-1", deletedAt: null },
          deletedAt: null,
        },
      })
    );

    const body = await res.json();
    expect(body.refinementRun).toMatchObject({
      status: "COMPLETED",
      findingsHidden: 1,
    });
    expect(body.results[0]).toMatchObject({
      grade: "A-",
      score: 91,
      cleanupEffort: "S",
      summary: "Dependencies are mostly healthy, but one package is lagging.",
      markdownRaw: "# Refined report",
      hiddenCount: 1,
      severityCounts: {
        CRITICAL: 0,
        HIGH: 1,
        MEDIUM: 2,
        LOW: 0,
        INFO: 0,
      },
      sourceCounts: {
        LLM: 1,
        STATIC_ANALYZER: 2,
      },
    });
    expect(body.overallCleanupEffort).toBe("M");
    expect(body.gradingModel).toBe("ceiling_v1");
    expect(body.costSummary).toMatchObject({
      actualCostUsd: 0.97,
      actualCostMode: "ledger",
      estimatedCostUsd: 1.1,
      estimatedCostLowUsd: 0.8,
      estimatedCostHighUsd: 1.4,
      estimatedTokens: 858_000,
      estimateBasis: "model",
      totalTokens: 120_000,
      durationMs: 50,
      domainCount: 1,
      engine: "claude_cli",
    });
  });

  // A single-domain re-audit replaces one result inside an older run. The
  // domain page shows the result's own date, not the run's start date.
  it("selects and returns each result's own date", async () => {
    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          results: expect.objectContaining({
            select: expect.objectContaining({ createdAt: true }),
          }),
        }),
      })
    );
    const body = await res.json();
    expect(body.results[0].createdAt).toBe("2026-12-01T02:50:29.215Z");
  });

  it("returns expectedDomainCount from the live active-prompt count", async () => {
    const run = await mockAuditRunFindFirst();
    mockAuditRunFindFirst.mockResolvedValue({ ...run, status: "RUNNING" });
    mockAuditPromptFindMany.mockResolvedValue(activePromptRows(12));

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.expectedDomainCount).toBe(12);
    // Same source of truth as POST /api/runs/[id]/continue: active prompts only.
    expect(mockAuditPromptFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { active: true } })
    );
  });

  it("counts the active prompts while a run without a plan has no results yet", async () => {
    const run = await mockAuditRunFindFirst();
    mockAuditRunFindFirst.mockResolvedValue({ ...run, status: "RUNNING", phasePlan: null, results: [] });

    const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

    expect(body.expectedDomainCount).toBe(16);
    expect(body.coverage).toMatchObject({ basis: "rows", planned: 0, complete: false });
  });

  it.each([
    ["COMPLETED", [["SECURITY", "DEPENDENCIES"], ["TESTING"]], 3],
    ["RUNNING", [["SECURITY", "DEPENDENCIES"], ["TESTING"]], 3],
    // An older run has no plan: once it ended, its own results are its domains.
    ["COMPLETED", null, 1],
  ])("counts the domains of the run on %s with the plan %j", async (status, phasePlan, expected) => {
    const run = await mockAuditRunFindFirst();
    mockAuditRunFindFirst.mockResolvedValue({ ...run, status, phasePlan });

    const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

    expect(body.expectedDomainCount).toBe(expected);
  });

  it("returns the active domains in audit order for the per-domain rows", async () => {
    mockAuditPromptFindMany.mockResolvedValue([
      { id: "prompt-security", domain: "SECURITY" },
      { id: "prompt-architecture", domain: "ARCHITECTURE" },
    ]);

    const res = await GET(makeReq(), makeCtx("run-1"));

    const body = await res.json();
    expect(body.activeDomains).toEqual(["SECURITY", "ARCHITECTURE"]);
    expect(mockAuditPromptFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: { id: true, domain: true }, orderBy: { domain: "asc" } })
    );
  });

  it("lists a domain with two active prompt versions once and counts it once", async () => {
    mockAuditPromptFindMany.mockResolvedValue([
      { id: "prompt-security", domain: "SECURITY" },
      { id: "prompt-architecture-v1", domain: "ARCHITECTURE" },
      { id: "prompt-architecture-v2", domain: "ARCHITECTURE" },
    ]);
    const run = await mockAuditRunFindFirst();
    mockAuditRunFindFirst.mockResolvedValue({ ...run, status: "RUNNING" });

    const res = await GET(makeReq(), makeCtx("run-1"));

    const body = await res.json();
    expect(body.activeDomains).toEqual(["SECURITY", "ARCHITECTURE"]);
    expect(body.expectedDomainCount).toBe(2);
  });

  describe("promptProgress", () => {
    const createdAt = new Date("2026-11-24T22:59:42.522Z");

    function preparingPromptsRun(engine = "claude_cli") {
      mockAuditRunFindFirst.mockResolvedValue({
        id: "run-1",
        projectId: "proj-1",
        status: "PREPARING_PROMPTS",
        createdAt,
        engine,
        keySource: "managed",
        estimatedCostUsd: null,
        estimatedCostLowUsd: null,
        estimatedCostHighUsd: null,
        estimatedTokens: null,
        estimateBasis: null,
        project: { id: "proj-1", slug: "my-project", name: "Project" },
        refinementRun: null,
        results: [],
        staticAnalyzerRuns: [],
      });
      mockFindingGroupBy.mockReset().mockResolvedValue([]);
      mockApiUsageGroupBy.mockResolvedValue([]);
    }

    it("is null outside PREPARING_PROMPTS and reads neither configs nor the queue", async () => {
      const res = await GET(makeReq(), makeCtx("run-1"));

      const body = await res.json();
      expect(body.promptProgress).toBeNull();
      expect(mockPromptConfigFindMany).not.toHaveBeenCalled();
      expect(mockPromptQueueGetActive).not.toHaveBeenCalled();
    });

    it("marks prompts saved since the run started as done and reads the current domain from this run's job", async () => {
      preparingPromptsRun();
      mockPromptConfigFindMany.mockResolvedValue([
        { auditPromptId: "prompt-ARCHITECTURE" },
        { auditPromptId: "prompt-SECURITY" },
      ]);
      mockPromptQueueGetActive.mockResolvedValue([
        {
          data: { projectId: "proj-2", auditRunId: "run-other" },
          progress: { completed: 9, total: 16, currentDomain: "LOGGING" },
        },
        {
          data: { projectId: "proj-1", auditRunId: "run-1" },
          progress: { completed: 2, total: 16, currentDomain: "CODE_QUALITY" },
        },
      ]);

      const res = await GET(makeReq(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.promptProgress).toEqual({
        doneDomains: ["SECURITY", "ARCHITECTURE"],
        failedDomains: [],
        currentDomain: "CODE_QUALITY",
      });
      expect(mockPromptConfigFindMany).toHaveBeenCalledWith({
        where: {
          projectId: "proj-1",
          updatedAt: { gte: createdAt },
          auditPrompt: { active: true },
        },
        select: { auditPromptId: true },
      });
    });

    it("counts a domain with two active versions as done only when both are saved", async () => {
      preparingPromptsRun();
      mockAuditPromptFindMany.mockResolvedValue([
        { id: "prompt-security", domain: "SECURITY" },
        { id: "prompt-architecture-v1", domain: "ARCHITECTURE" },
        { id: "prompt-architecture-v2", domain: "ARCHITECTURE" },
      ]);
      mockPromptConfigFindMany.mockResolvedValue([
        { auditPromptId: "prompt-security" },
        { auditPromptId: "prompt-architecture-v1" },
      ]);
      mockPromptQueueGetActive.mockResolvedValue([]);

      const res = await GET(makeReq(), makeCtx("run-1"));

      const body = await res.json();
      expect(body.promptProgress.doneDomains).toEqual(["SECURITY"]);
    });

    function jobAt(currentDomain: string, completed: number, total = 16) {
      mockPromptQueueGetActive.mockResolvedValue([
        {
          data: { projectId: "proj-1", auditRunId: "run-1" },
          progress: { completed, total, currentDomain },
        },
      ]);
    }

    it("marks an earlier unsaved domain failed once the generator finished every earlier prompt", async () => {
      // SECURITY, ARCHITECTURE, PERFORMANCE: the generator started PERFORMANCE
      // after both earlier prompts finished, and only SECURITY was saved.
      preparingPromptsRun();
      mockPromptConfigFindMany.mockResolvedValue([{ auditPromptId: "prompt-SECURITY" }]);
      jobAt("PERFORMANCE", 2);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.promptProgress).toEqual({
        doneDomains: ["SECURITY"],
        failedDomains: ["ARCHITECTURE"],
        currentDomain: "PERFORMANCE",
      });
    });

    it("marks every unsaved domain failed once the generator finished every prompt", async () => {
      preparingPromptsRun();
      mockPromptConfigFindMany.mockResolvedValue(
        activePromptRows(16)
          .filter((prompt) => prompt.domain !== "TESTING")
          .map((prompt) => ({ auditPromptId: prompt.id }))
      );
      mockPromptQueueGetActive.mockResolvedValue([
        {
          data: { projectId: "proj-1", auditRunId: "run-1" },
          progress: { completed: 16, total: 16, currentDomain: null },
        },
      ]);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.promptProgress.failedDomains).toEqual(["TESTING"]);
      expect(body.promptProgress.currentDomain).toBeNull();
    });

    it("does not mark a domain failed while an earlier prompt can still run, whatever the run's engine", async () => {
      // The prompt job carries no engine, so the generator may run in parallel
      // on a CLI-engine run: one earlier prompt has not finished yet.
      preparingPromptsRun("claude_cli");
      mockPromptConfigFindMany.mockResolvedValue([{ auditPromptId: "prompt-SECURITY" }]);
      jobAt("PERFORMANCE", 1);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.promptProgress.failedDomains).toEqual([]);
    });

    it("does not mark a domain failed when the job's prompt count differs from the active prompts", async () => {
      preparingPromptsRun();
      mockPromptConfigFindMany.mockResolvedValue([{ auditPromptId: "prompt-SECURITY" }]);
      jobAt("PERFORMANCE", 2, 17);

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.promptProgress.failedDomains).toEqual([]);
    });

    it("counts every active version of the current domain before it marks earlier domains failed", async () => {
      preparingPromptsRun();
      mockAuditPromptFindMany.mockResolvedValue([
        { id: "prompt-security", domain: "SECURITY" },
        { id: "prompt-architecture-v1", domain: "ARCHITECTURE" },
        { id: "prompt-architecture-v2", domain: "ARCHITECTURE" },
      ]);
      mockPromptConfigFindMany.mockResolvedValue([]);

      // One prompt finished: SECURITY, or the other ARCHITECTURE version.
      jobAt("ARCHITECTURE", 1, 3);
      const unsure = await (await GET(makeReq(), makeCtx("run-1"))).json();
      // Two finished: SECURITY and one ARCHITECTURE version.
      jobAt("ARCHITECTURE", 2, 3);
      const settled = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(unsure.promptProgress.failedDomains).toEqual([]);
      expect(settled.promptProgress.failedDomains).toEqual(["SECURITY"]);
    });

    it("reads the job progress before the saved prompts, so a save the job reports is seen", async () => {
      preparingPromptsRun();
      mockPromptConfigFindMany.mockResolvedValue([]);
      let release: (jobs: unknown[]) => void = () => {};
      mockPromptQueueGetActive.mockReturnValue(
        new Promise((resolve) => {
          release = resolve;
        })
      );

      const pending = GET(makeReq(), makeCtx("run-1"));
      await vi.waitFor(() => expect(mockPromptQueueGetActive).toHaveBeenCalled());
      expect(mockPromptConfigFindMany).not.toHaveBeenCalled();
      release([]);
      const res = await pending;

      expect(res.status).toBe(200);
      expect(mockPromptConfigFindMany).toHaveBeenCalledTimes(1);
    });

    it("returns no current domain when this run has no active job yet", async () => {
      preparingPromptsRun();
      mockPromptConfigFindMany.mockResolvedValue([]);
      mockPromptQueueGetActive.mockResolvedValue([
        {
          data: { projectId: "proj-2", auditRunId: "run-other" },
          progress: { completed: 1, total: 16, currentDomain: "LOGGING" },
        },
      ]);

      const res = await GET(makeReq(), makeCtx("run-1"));

      const body = await res.json();
      expect(body.promptProgress).toEqual({ doneDomains: [], failedDomains: [], currentDomain: null });
    });

    it("still answers 200 with the done domains when Redis fails, and logs it", async () => {
      preparingPromptsRun();
      mockPromptConfigFindMany.mockResolvedValue([{ auditPromptId: "prompt-TESTING" }]);
      mockPromptQueueGetActive.mockRejectedValue(new Error("ECONNREFUSED"));
      const { log } = await import("@/lib/logger");

      const res = await GET(makeReq(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.promptProgress).toEqual({
        doneDomains: ["TESTING"],
        failedDomains: [],
        currentDomain: null,
      });
      expect(log.warn).toHaveBeenCalledWith(
        "[runs/[id]] prompt-generation progress unavailable",
        expect.objectContaining({ auditRunId: "run-1", error: "ECONNREFUSED" })
      );
    });

    it("stops waiting when Redis does not answer, still answers 200, and logs it", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        preparingPromptsRun();
        mockPromptConfigFindMany.mockResolvedValue([{ auditPromptId: "prompt-TESTING" }]);
        // The shared Redis client retries forever while it reconnects, so the
        // command neither resolves nor rejects.
        mockPromptQueueGetActive.mockReturnValue(new Promise(() => {}));
        const { log } = await import("@/lib/logger");

        const pending = GET(makeReq(), makeCtx("run-1"));
        await vi.advanceTimersByTimeAsync(2_000);
        const res = await pending;

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.promptProgress).toEqual({
          doneDomains: ["TESTING"],
          failedDomains: [],
          currentDomain: null,
        });
        expect(log.warn).toHaveBeenCalledWith(
          "[runs/[id]] prompt-generation progress unavailable",
          expect.objectContaining({
            auditRunId: "run-1",
            error: expect.stringContaining("timed out"),
          })
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("auditProgress", () => {
    // The plan the runner wrote for a real run (2026-11-25, Claude CLI).
    const plan: AuditDomain[][] = [
      ["ARCHITECTURE"],
      ["SECURITY", "CODE_QUALITY", "PERFORMANCE"],
      ["DATA_MANAGEMENT", "BUSINESS_RULES", "ERROR_HANDLING", "INTEGRATIONS", "DEPENDENCIES"],
      ["SCALABILITY", "LOGGING", "TESTING", "DEVOPS"],
      ["API_DOCUMENTATION", "ACCESSIBILITY"],
      ["SYSTEM_GUIDE"],
    ];
    const runOrder = plan.flat();

    function gradedResult(domain: AuditDomain) {
      return {
        id: `result-${domain}`,
        grade: null,
        gradeRefined: "C",
        cleanupEffort: "M",
        score: null,
        scoreRefined: null,
        summary: null,
        markdownRaw: "# Report",
        markdownRefined: null,
        refinedSeverityCounts: null,
        tokensUsed: 100,
        durationMs: 60_000,
        auditPrompt: { domain, name: domain },
        _count: { findings: 0 },
      };
    }

    function runningRun({
      engine = "claude_cli",
      status = "RUNNING",
      currentPhase = 4,
      finished = runOrder.slice(0, 12),
      phasePlan = plan,
    }: {
      engine?: string;
      status?: string;
      currentPhase?: number | null;
      finished?: AuditDomain[];
      phasePlan?: unknown;
    } = {}) {
      mockAuditRunFindFirst.mockResolvedValue({
        id: "run-1",
        projectId: "proj-1",
        status,
        currentPhase,
        phasePlan,
        createdAt: new Date("2026-11-24T22:59:42.522Z"),
        engine,
        keySource: "managed",
        estimatedCostUsd: null,
        estimatedCostLowUsd: null,
        estimatedCostHighUsd: null,
        estimatedTokens: null,
        estimateBasis: null,
        project: { id: "proj-1", slug: "my-project", name: "Project" },
        refinementRun: null,
        results: finished.map(gradedResult),
        staticAnalyzerRuns: [],
      });
      mockFindingGroupBy.mockReset().mockResolvedValue([]);
      mockApiUsageGroupBy.mockResolvedValue([]);
    }

    it("names the domain a CLI run audits now, in the order the run goes", async () => {
      runningRun();

      const res = await GET(makeReq(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.auditProgress).toEqual({
        order: runOrder,
        inFlightDomains: ["DEVOPS"],
      });
    });

    it("names every unfinished domain of the phase on a parallel engine", async () => {
      runningRun({ engine: "claude_sdk", finished: runOrder.slice(0, 10) });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.auditProgress.inFlightDomains).toEqual(["LOGGING", "TESTING", "DEVOPS"]);
    });

    it("keeps the run's plan when a prompt is turned off during the run", async () => {
      // SECURITY was turned off after the run started; the runner still audits it.
      mockAuditPromptFindMany.mockResolvedValue(
        activePromptRows(16).filter((prompt) => prompt.domain !== "SECURITY")
      );
      runningRun({ currentPhase: 2, finished: ["ARCHITECTURE"] });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.auditProgress.order).toEqual(runOrder);
      expect(body.auditProgress.inFlightDomains).toEqual(["SECURITY"]);
    });

    it("does not read the project's phases, which can change during the run", async () => {
      runningRun();

      await GET(makeReq(), makeCtx("run-1"));

      const findFirstArg = mockAuditRunFindFirst.mock.calls[0][0] as {
        include: { project: { select: Record<string, unknown> } };
      };
      expect(findFirstArg.include.project.select.config).toBeUndefined();
    });

    it("names no domain for a run without a plan", async () => {
      runningRun({ phasePlan: null });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.auditProgress).toBeNull();
    });

    it("is null outside RUNNING", async () => {
      runningRun({ status: "REFINING" });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.auditProgress).toBeNull();
    });

    it("sends the run's plan on a finished run, for the header phase grid", async () => {
      runningRun({ status: "COMPLETED", currentPhase: 6, finished: runOrder });

      const body = await (await GET(makeReq(), makeCtx("run-1"))).json();

      expect(body.phasePlan).toEqual(plan);
    });

    it("sends no plan for a run without one or with a malformed one", async () => {
      runningRun({ status: "COMPLETED", phasePlan: null });
      expect((await (await GET(makeReq(), makeCtx("run-1"))).json()).phasePlan).toBeNull();

      runningRun({ status: "COMPLETED", phasePlan: [["NOT_A_DOMAIN"]] });
      expect((await (await GET(makeReq(), makeCtx("run-1"))).json()).phasePlan).toBeNull();
    });
  });

  it("selects and returns run slug + project slug for slug-based links", async () => {
    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const findFirstArg = mockAuditRunFindFirst.mock.calls[0][0] as {
      include: { project: { select: Record<string, boolean> } };
    };
    expect(findFirstArg.include.project.select.slug).toBe(true);

    const body = await res.json();
    expect(body.slug).toBe("2026-06-16");
    expect(body.project.slug).toBe("my-project");
  });

  it("counts the project's live completed runs, so the run page knows where its back link goes", async () => {
    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const findFirstArg = mockAuditRunFindFirst.mock.calls[0][0] as {
      include: { project: { select: Record<string, unknown> } };
    };
    expect(findFirstArg.include.project.select._count).toEqual({
      select: { auditRuns: { where: { status: "COMPLETED", deletedAt: null } } },
    });
  });

  it("returns secretsRedactedCount scoped to the run", async () => {
    mockFindingCount.mockReset().mockResolvedValue(4);

    const res = await GET(makeReq(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockFindingCount).toHaveBeenCalledWith({
      where: {
        auditResult: { auditRunId: "run-1" },
        deletedAt: null,
        redactionApplied: true,
      },
    });
    const body = await res.json();
    expect(body.secretsRedactedCount).toBe(4);
  });

  it("recomputes BYOK notional cost from real tokens instead of returning ledger $0", async () => {
    mockAuditRunFindFirst.mockResolvedValueOnce({
      id: "run-1",
      engine: "claude_sdk",
      keySource: "byok",
      estimatedCostUsd: null,
      estimatedCostLowUsd: null,
      estimatedCostHighUsd: null,
      estimatedTokens: null,
      estimateBasis: null,
      project: { id: "proj-1", name: "Project" },
      overallCleanupEffort: null,
      gradingModel: null,
      refinementRun: null,
      results: [],
      staticAnalyzerRuns: [],
    });
    mockFindingGroupBy.mockReset().mockResolvedValue([]);
    mockApiUsageGroupBy.mockResolvedValueOnce([
      {
        model: "claude-sonnet-4-20250514",
        _sum: {
          costUsd: new Prisma.Decimal("0"),
          inputTokens: 60_000,
          outputTokens: 6_000,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        },
      },
    ]);

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.costSummary.actualCostMode).toBe("byok_notional");
    expect(body.costSummary.actualCostUsd).toBe(0.27);
    expect(body.costSummary.totalTokens).toBe(66_000);
  });

  it("returns a null ledger cost (not $0) when a completed run has no usage rows", async () => {
    // Partial-failure edge: the run completed but no ApiUsage rows were
    // recorded. The summary must report null (rendered as "--"), keep the
    // ledger mode, and still surface the persisted estimate for context.
    mockApiUsageGroupBy.mockResolvedValueOnce([]);

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.costSummary.actualCostMode).toBe("ledger");
    expect(body.costSummary.actualCostUsd).toBeNull();
    expect(body.costSummary.totalTokens).toBe(0);
    expect(body.costSummary.estimatedCostUsd).toBe(1.1);
  });

  it("returns no dollar cost for codex_cli while keeping tokens", async () => {
    mockAuditRunFindFirst.mockResolvedValueOnce({
      id: "run-1",
      engine: "codex_cli",
      keySource: "managed",
      estimatedCostUsd: null,
      estimatedCostLowUsd: null,
      estimatedCostHighUsd: null,
      estimatedTokens: null,
      estimateBasis: null,
      project: { id: "proj-1", name: "Project" },
      refinementRun: null,
      results: [],
      staticAnalyzerRuns: [],
    });
    mockFindingGroupBy.mockReset().mockResolvedValue([]);
    mockApiUsageGroupBy.mockResolvedValueOnce([
      {
        model: "codex-cli",
        _sum: {
          costUsd: new Prisma.Decimal("99"),
          inputTokens: 40_000,
          outputTokens: 2_000,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        },
      },
    ]);

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.costSummary.actualCostMode).toBe("none");
    expect(body.costSummary.actualCostUsd).toBeNull();
    expect(body.costSummary.totalTokens).toBe(42_000);
  });

  it("includes admin-only cost breakdown by kind and lost work", async () => {
    mockGetAuthSession.mockResolvedValueOnce({
      user: { id: "user-1", isSuperAdmin: true },
    });
    mockApiUsageGroupBy
      .mockResolvedValueOnce([
        {
          model: "claude-sonnet-4-20250514",
          _sum: {
            costUsd: new Prisma.Decimal("0.97"),
            inputTokens: 100_000,
            outputTokens: 20_000,
            cacheReadTokens: null,
            cacheCreationTokens: null,
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          kind: "AUDIT",
          _sum: {
            costUsd: new Prisma.Decimal("0.70"),
            inputTokens: 80_000,
            outputTokens: 10_000,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
          _count: { _all: 2 },
        },
        {
          kind: "RECONCILE_RESCAN",
          _sum: {
            costUsd: new Prisma.Decimal("0.27"),
            inputTokens: 20_000,
            outputTokens: 10_000,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
          _count: { _all: 1 },
        },
      ]);
    mockApiUsageAggregate.mockResolvedValueOnce({
      _sum: {
        costUsd: new Prisma.Decimal("0.11"),
        inputTokens: 5_000,
        outputTokens: 1_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      _count: { _all: 1 },
    });

    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.costBreakdown).toEqual({
      byKind: [
        { kind: "AUDIT", costUsd: 0.7, tokens: 90_000, calls: 2 },
        { kind: "RECONCILE_RESCAN", costUsd: 0.27, tokens: 30_000, calls: 1 },
      ],
      lostWork: {
        costUsd: 0.11,
        tokens: 6_000,
        calls: 1,
      },
    });
    expect(mockApiUsageAggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          auditRunId: "run-1",
          metadata: { path: ["lostWork"], equals: true },
        }),
      })
    );
  });

  it("omits costBreakdown for non-admin users and never queries the admin-only rows", async () => {
    // Default session (beforeEach) is non-admin: isSuperAdmin === false.
    const res = await GET(makeReq(), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    // Gate is server-side: the field must be absent, not an empty payload.
    expect(body.costBreakdown).toBeUndefined();
    // The by-kind breakdown and lostWork aggregate must not even be queried for
    // a non-admin — only the single model groupBy that powers the public total.
    expect(mockApiUsageGroupBy).toHaveBeenCalledTimes(1);
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
  });
});
