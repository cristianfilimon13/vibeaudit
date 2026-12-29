import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma";

const mockRunPipeline = vi.hoisted(() => vi.fn());
const mockPersistRefinement = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockEnsureSafeClone = vi.hoisted(() => vi.fn());
const mockResolveKey = vi.hoisted(() => vi.fn());
const mockSendQualityPrompt = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (...args: unknown[]) => mockTransaction(...args),
    auditRun: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      updateMany: (...args: unknown[]) => mockAuditRunUpdateMany(...args),
    },
  },
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

vi.mock("@/lib/audit/refinement/pipeline", () => ({
  runPipeline: (...args: unknown[]) => mockRunPipeline(...args),
}));

vi.mock("@/lib/audit/refinement/persistence", () => ({
  persistRefinement: (...args: unknown[]) => mockPersistRefinement(...args),
}));

vi.mock("@/lib/github/ensure-safe-clone", () => ({
  ensureSafeClone: (...args: unknown[]) => mockEnsureSafeClone(...args),
}));

vi.mock("@/lib/audit/anthropic-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/anthropic-key")>()),
  resolveClaudeKeyForRun: (...args: unknown[]) => mockResolveKey(...args),
}));

// The edges of the reviewer: the model call, the usage ledger and Redis (no
// cached verdict, every lock won).
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mockSendQualityPrompt(...args),
}));

vi.mock("@/lib/usage/record", () => ({ recordUsage: async () => undefined }));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    mget: async (...keys: string[]) => keys.map(() => null),
    set: async () => "OK",
    pipeline: () => {
      const replies: Array<[null, string]> = [];
      return {
        set: () => replies.push([null, "OK"]),
        del: () => replies.push([null, "OK"]),
        exec: async () => replies,
      };
    },
  }),
}));

import type * as PersistenceModule from "@/lib/audit/refinement/persistence";
import type * as PipelineModule from "@/lib/audit/refinement/pipeline";
import { refineAuditRun } from "@/lib/audit/refinement";
import { severityGroups } from "@tests/helpers/severity-groups";

describe("refineAuditRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAuditBackend.mockImplementation(async (preferredEngine?: string | null) => ({
      engine: (preferredEngine ?? "claude_api") as
        | "claude_api"
        | "claude_cli"
        | "claude_sdk"
        | "codex_cli",
    }));
    mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
    mockEnsureSafeClone.mockResolvedValue(true);
    mockPersistRefinement.mockResolvedValue(undefined);
    mockFindUnique.mockResolvedValue({
      id: "run-1",
      projectId: "project-1",
      engine: "codex_cli",
      branch: "main",
      project: { id: "project-1", userId: "user-1", repoPath: "/tmp/repo" },
      refinementRun: {
        status: "PENDING",
        completedAt: null,
        reviewerCostUsd: { toString: () => "0" },
      },
      results: [
        {
          id: "result-1",
          markdownRaw: "# Raw",
          markdownRefined: null,
          grade: "B",
          gradeRefined: null,
          score: 82,
          scoreRefined: null,
          refinedSeverityCounts: null,
          auditPrompt: { domain: "SECURITY" },
          findings: [
            {
              id: "finding-1",
              severity: "HIGH",
              reviewedSeverity: null,
              title: "Finding title",
              description: "Finding description",
              filePath: "src/app.ts",
              lineNumber: 12,
              codeSnippet: "const leaked = true;",
              suggestion: null,
              acceptedRiskId: null,
              sourceMetadata: null,
              qualityStatus: null,
              visibleInReport: true,
              qualityReasons: [],
              redactionApplied: false,
              duplicateGroupKey: null,
              duplicateOfId: null,
              reviewerVerdict: null,
              reviewerReason: null,
              reviewerCitation: null,
            },
          ],
        },
      ],
    });
  });

  it("completes without opening the clone when only compiled results were filtered out", async () => {
    const row = await mockFindUnique();
    mockFindUnique.mockResolvedValueOnce({ ...row, results: [] });
    mockEnsureSafeClone.mockRejectedValue(new Error("missing clone"));
    mockRunPipeline.mockImplementation(async (_rules, context) => ({ context, outcomes: [] }));
    expect(await refineAuditRun("run-1")).toMatchObject({ status: "COMPLETED", findingsInput: 0 });
    expect(mockEnsureSafeClone).not.toHaveBeenCalled();
  });

  it("returns refined counts and persists a completed run without throwing", async () => {
    mockRunPipeline.mockImplementation(async (_rules, context) => {
      context.findings[0]!.visibleInReport = false;
      context.findings[0]!.qualityStatus = "CONTRADICTED";
      context.telemetry.summary = { overallGradeRefined: "C+" };
      await context.heartbeat?.();
      return { context, outcomes: [] };
    });

    const summary = await refineAuditRun("run-1");

    expect(summary).toEqual({
      auditRunId: "run-1",
      status: "COMPLETED",
      findingsInput: 1,
      findingsVisible: 0,
      findingsHidden: 1,
    });
    // The heartbeat lives in refineAuditRun (withAuditRunHeartbeat around
    // runPipeline). Its seed initializes both progress clocks; ctx.heartbeat() is
    // a progress tick (no DB write), read by the heartbeat to advance lastProgressAt.
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "run-1" }),
      data: { updatedAt: expect.any(Date), lastProgressAt: expect.any(Date) },
    });
    expect(mockPersistRefinement).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({
        context: expect.objectContaining({
          engine: "codex_cli",
          telemetry: expect.objectContaining({
            summary: { overallGradeRefined: "C+" },
          }),
        }),
      }),
      "COMPLETED",
      null,
      undefined
    );
    expect(mockResolveAuditBackend).toHaveBeenCalledWith("codex_cli", {
      allowMissingApiKey: undefined,
    });
  });

  it("soft-fails and returns FAILED when pipeline throws", async () => {
    mockRunPipeline.mockRejectedValue(new Error("pipeline blew up"));

    const summary = await refineAuditRun("run-1");

    expect(summary.status).toBe("FAILED");
    expect(mockPersistRefinement).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ outcomes: [] }),
      "FAILED",
      "Quality review failed. The details are in the server log (run run-1).",
      undefined
    );
  });

  it("is idempotent across repeated runs with the same input", async () => {
    mockRunPipeline.mockImplementation(async (_rules, context) => ({
      context,
      outcomes: [],
    }));

    const first = await refineAuditRun("run-1");
    const second = await refineAuditRun("run-1");

    expect(first).toEqual(second);
  });

  it("returns persisted summary without rerunning when refinement is already completed", async () => {
    mockFindUnique.mockResolvedValueOnce({
      id: "run-1",
      projectId: "project-1",
      engine: "codex_cli",
      branch: "main",
      project: { id: "project-1", userId: "user-1", repoPath: "/tmp/repo" },
      refinementRun: {
        status: "COMPLETED",
        completedAt: new Date("2026-06-11T00:00:00Z"),
        reviewerCostUsd: { toString: () => "0" },
        findingsInput: 12,
        findingsVisible: 9,
        findingsHidden: 3,
      },
      results: [],
    });

    const summary = await refineAuditRun("run-1");

    expect(summary).toEqual({
      auditRunId: "run-1",
      status: "COMPLETED",
      findingsInput: 12,
      findingsVisible: 9,
      findingsHidden: 3,
    });
    expect(mockRunPipeline).not.toHaveBeenCalled();
    expect(mockPersistRefinement).not.toHaveBeenCalled();
  });

  it("bypasses the idempotency guard when force=true", async () => {
    mockFindUnique.mockResolvedValueOnce({
      id: "run-1",
      projectId: "project-1",
      engine: "codex_cli",
      branch: "main",
      project: { id: "project-1", userId: "user-1", repoPath: "/tmp/repo" },
      refinementRun: {
        status: "COMPLETED",
        completedAt: new Date("2026-06-11T00:00:00Z"),
        reviewerCostUsd: { toString: () => "0" },
        findingsInput: 12,
        findingsVisible: 9,
        findingsHidden: 3,
      },
      results: [
        {
          id: "result-1",
          markdownRaw: "# Raw",
          markdownRefined: null,
          grade: "B",
          gradeRefined: null,
          score: 82,
          scoreRefined: null,
          refinedSeverityCounts: null,
          auditPrompt: { domain: "SECURITY" },
          findings: [],
        },
      ],
    });
    mockRunPipeline.mockResolvedValue({
      context: {
        findings: [],
        results: [],
        telemetry: { status: "RUNNING" },
      },
      outcomes: [],
    });

    await refineAuditRun("run-1", { force: true });

    expect(mockRunPipeline).toHaveBeenCalledTimes(1);
  });
});

// An old run: an earlier reviewer rule decided its findings and its grade. The
// real rules and the real write run here, on rows kept in memory.
describe("refineAuditRun on a run that an older reviewer rule refined", () => {
  const CODE = "const leaked = process.argv[2];";
  const CITED_CODE = "export const config = { leaked };";

  type Row = Record<string, unknown> & { id: string };
  type Answer = { verdict: string; citation: string | null };

  let cloneBase: string;
  let previousCloneBase: string | undefined;
  let rows: Row[];
  let results: Row[];
  let runRow: Record<string, unknown>;
  let refinementRow: Record<string, unknown>;

  const byUncertain = {
    qualityStatus: "WEAK_EVIDENCE",
    visibleInReport: false,
    qualityReasons: ["reviewer.review_findings"],
    reviewerVerdict: "UNCERTAIN",
    reviewerReason: "The old reason.",
  };
  const byContradiction = {
    ...byUncertain,
    qualityStatus: "CONTRADICTED",
    reviewerVerdict: "CONTRADICTED",
  };
  const weakOnDisk = {
    ...byUncertain,
    qualityReasons: ["evidence.line_contains_signal", "reviewer.review_findings"],
  };
  const verifiedWeak = {
    ...weakOnDisk,
    qualityStatus: "VERIFIED",
    visibleInReport: true,
    reviewerVerdict: "VERIFIED",
    reviewerCitation: CITED_CODE,
    codeSnippet: null,
    severity: "MEDIUM",
    reviewedSeverity: "HIGH",
  };

  function row(id: string, overrides: Record<string, unknown> = {}): Row {
    return {
      id,
      auditResultId: "result-1",
      status: "OPEN",
      severity: "HIGH",
      reviewedSeverity: null,
      title: `Leaked value ${id}`,
      description: "The value is leaked.",
      filePath: "src/app.ts",
      lineNumber: 1,
      codeSnippet: CODE,
      suggestion: "Remove it.",
      acceptedRiskId: null,
      sourceMetadata: null,
      qualityStatus: null,
      visibleInReport: true,
      qualityReasons: [],
      redactionApplied: false,
      fingerprint: `fp-${id}`,
      duplicateGroupKey: null,
      duplicateOfId: null,
      reviewerVerdict: null,
      reviewerReason: null,
      reviewerCitation: null,
      ...overrides,
    };
  }

  const stored = (id: string) => rows.find((r) => r.id === id)!;
  const rerun = () => refineAuditRun("run-1", { force: true });

  function sentIds(user: string): string[] {
    return rows.map((r) => r.id).filter((id) => user.includes(`"${id}"`));
  }

  function reviewedIds(): string[] {
    return mockSendQualityPrompt.mock.calls.flatMap((call) => sentIds(call[1] as string));
  }

  /** What the reviewer model says now, for every finding it gets. */
  function reviewerAnswers(answer: Answer) {
    mockSendQualityPrompt.mockImplementation(async (_system: string, user: string) => ({
      response: {
        content: JSON.stringify({
          results: sentIds(user).map((findingId) => ({
            findingId,
            reason: "The new reason.",
            reviewedSeverity: null,
            ...answer,
          })),
        }),
        model: "claude-sonnet-4-6",
        inputTokens: 10,
        outputTokens: 10,
      },
      viaCli: true,
    }));
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    cloneBase = mkdtempSync(join(tmpdir(), "refine-old-run-"));
    previousCloneBase = process.env.CLONE_BASE_DIR;
    process.env.CLONE_BASE_DIR = cloneBase;
    const file = join(cloneBase, "fs", "project-1", "src", "app.ts");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${CODE}\n${CITED_CODE}\n`);

    rows = [];
    results = [
      {
        id: "result-1",
        markdownRaw: "# Raw",
        markdownRefined: "# Raw",
        grade: "D",
        gradeRefined: "A",
        findingsCompleteAt: null,
        createdAt: new Date("2026-06-11T00:00:00Z"),
        auditPrompt: { domain: "SECURITY" },
      },
      {
        id: "result-2",
        markdownRaw: "# Raw",
        markdownRefined: "# Raw",
        grade: "A",
        gradeRefined: "A",
        findingsCompleteAt: null,
        createdAt: new Date("2026-06-11T00:00:00Z"),
        auditPrompt: { domain: "CODE_QUALITY" },
      },
    ];
    runRow = { overallGradeRefined: "A" };
    refinementRow = {
      status: "COMPLETED",
      completedAt: new Date("2026-06-11T00:00:00Z"),
      reviewerCostUsd: "0",
      findingsInput: 1,
      findingsVisible: 0,
      findingsHidden: 1,
    };

    const pipeline = await vi.importActual<typeof PipelineModule>(
      "@/lib/audit/refinement/pipeline"
    );
    const persistence = await vi.importActual<typeof PersistenceModule>(
      "@/lib/audit/refinement/persistence"
    );
    mockRunPipeline.mockImplementation(pipeline.runPipeline);
    mockPersistRefinement.mockImplementation(persistence.persistRefinement);
    mockEnsureSafeClone.mockResolvedValue(true);
    mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
    mockResolveAuditBackend.mockImplementation(async (engine: string) => ({ engine }));
    reviewerAnswers({ verdict: "UNCERTAIN", citation: null });

    mockFindUnique.mockImplementation(
      async ({ include }: { include: { results: { where: { id?: string } } } }) => ({
        id: "run-1",
        projectId: "project-1",
        status: "COMPLETED",
        engine: "codex_cli",
        branch: "main",
        project: {
          id: "project-1",
          userId: "user-1",
          repoType: "filesystem",
          repoPath: "/srv/source",
        },
        ...runRow,
        refinementRun: refinementRow,
        results: results
          .filter((r) => !include.results.where.id || r.id === include.results.where.id)
          .map((r) => ({
            ...r,
            findings: rows.filter((f) => f.auditResultId === r.id).map((f) => ({ ...f })),
          })),
      })
    );
    mockTransaction.mockImplementation(async (write: (tx: unknown) => Promise<unknown>) =>
      write({
        finding: {
          update: async ({ where, data }: { where: { id: string }; data: object }) =>
            Object.assign(stored(where.id), data),
          findMany: async () => rows,
          groupBy: async ({ where }: { where: { visibleInReport: true; status: { in: string[] } } }) =>
            severityGroups(rows.filter((f) =>
              f.visibleInReport === where.visibleInReport &&
              where.status.in.includes(String(f.status)))),
        },
        auditResult: {
          update: async ({ where, data }: { where: { id: string }; data: object }) =>
            Object.assign(results.find((r) => r.id === where.id)!, data),
          findMany: async () => results,
        },
        auditRun: {
          findUnique: async () => ({ phasePlan: null }),
          updateMany: async ({ data }: { data: object }) => {
            Object.assign(runRow, data);
            return { count: 1 };
          },
        },
        auditRefinementRun: {
          findUnique: async () => refinementRow,
          upsert: async ({ update }: { update: object }) => Object.assign(refinementRow, update),
        },
      })
    );
  });

  afterEach(() => {
    if (previousCloneBase === undefined) delete process.env.CLONE_BASE_DIR;
    else process.env.CLONE_BASE_DIR = previousCloneBase;
    rmSync(cloneBase, { recursive: true, force: true });
  });

  describe("an explicit rerun", () => {
    it.each(["FALSE_POSITIVE", "ACCEPTED_RISK", "OPEN"])("gives a failed domain with a finding marked %s no grade", async (status) => {
      Object.assign(results[0], {
        grade: null, findingsCompleteAt: null, markdownRaw: "# SECURITY Audit Failed\n\nError: Domain audit failed.",
      });
      rows = [row("f1", { ...byUncertain, status, severity: "CRITICAL" })];
      await rerun();

      expect(results[0]).toMatchObject({
        gradeRefined: null, scoreRefined: null, cleanupEffort: null, refinedSeverityCounts: Prisma.DbNull,
      });
      expect(runRow).toMatchObject({ overallGradeRefined: null, overallCleanupEffort: null });
      expect(refinementRow.summary).toMatchObject({ overallGradeRefined: null, overallCleanupEffort: null });
    });

    it("uses the triage status at write time when a user reopens a finding during review", async () => {
      rows = [row("f1", { ...byUncertain, status: "FALSE_POSITIVE", severity: "CRITICAL" })];
      const persist = await vi.importActual<typeof PersistenceModule>("@/lib/audit/refinement/persistence");
      mockPersistRefinement.mockImplementationOnce((...args: Parameters<typeof persist.persistRefinement>) => {
        stored("f1").status = "OPEN";
        return persist.persistRefinement(...args);
      });

      await rerun();

      expect(results[0].refinedSeverityCounts).toMatchObject({ CRITICAL: 1 });
      expect(results[0].gradeRefined).toBe("E");
      expect(runRow.overallGradeRefined).toBe("E");
      expect(refinementRow.summary).toMatchObject({ overallGradeRefined: "E" });
    });

    it("shows a HIGH finding that an uncertain verdict hid, and the grade follows", async () => {
      rows = [row("f1", byUncertain)];

      await rerun();

      expect(reviewedIds()).toEqual(["f1"]);
      expect(stored("f1")).toMatchObject({
        visibleInReport: true,
        qualityStatus: "VERIFIED",
        reviewerVerdict: "UNCERTAIN",
        reviewerReason: "The new reason.",
      });
      expect(results[0]).toMatchObject({ gradeRefined: "D" });
      expect(runRow).toMatchObject({ overallGradeRefined: "D" });
      expect(refinementRow).toMatchObject({
        findingsVisible: 1,
        findingsHidden: 0,
        findingsWeakEvidence: 0,
      });
    });

    it.each([
      ["no citation", null],
      ["a citation that is not in the code", "const leaked = false;"],
    ])("reviews again a contradiction with %s, and shows the finding", async (_label, citation) => {
      rows = [row("f1", { ...byContradiction, reviewerCitation: citation })];
      reviewerAnswers({ verdict: "CONTRADICTED", citation: null });

      await rerun();

      expect(reviewedIds()).toEqual(["f1"]);
      expect(stored("f1")).toMatchObject({ visibleInReport: true, reviewerVerdict: "UNCERTAIN" });
      expect(runRow).toMatchObject({ overallGradeRefined: "D" });
    });

    it("hides the finding again when the new verdict cites the code", async () => {
      rows = [row("f1", byContradiction)];
      reviewerAnswers({ verdict: "CONTRADICTED", citation: CODE });

      await rerun();

      expect(stored("f1")).toMatchObject({
        visibleInReport: false,
        qualityStatus: "CONTRADICTED",
        reviewerVerdict: "CONTRADICTED",
        reviewerCitation: CODE,
      });
    });

    it.each([
      ["the stored snippet", { codeSnippet: CODE, reviewerCitation: CODE }],
      ["the code around the line", { codeSnippet: null, reviewerCitation: CITED_CODE }],
    ])("keeps a contradiction whose citation is in %s, with no call", async (_label, finding) => {
      rows = [row("f1", { ...byContradiction, ...finding })];

      await rerun();

      expect(mockSendQualityPrompt).not.toHaveBeenCalled();
      expect(stored("f1")).toMatchObject({
        visibleInReport: false,
        qualityStatus: "CONTRADICTED",
        reviewerVerdict: "CONTRADICTED",
        reviewerReason: "The old reason.",
      });
      expect(runRow).toMatchObject({ overallGradeRefined: "A" });
    });

    it.each([
      [
        "the reviewer call fails",
        () => void mockSendQualityPrompt.mockRejectedValue(new Error("engine down")),
      ],
      [
        "the user's key is gone",
        () => {
          const load = mockFindUnique.getMockImplementation()!;
          mockFindUnique.mockImplementation(async (args: unknown) => ({
            ...(await load(args)),
            engine: "claude_api",
          }));
          mockResolveKey.mockRejectedValue(new Error("no key"));
        },
      ],
    ])("follows the same rule when %s", async (_label, breakReviewer) => {
      rows = [
        row("uncertain", { ...byUncertain, reviewedSeverity: "INFO" }),
        row("bare", byContradiction),
        row("cited", { ...byContradiction, reviewerCitation: CODE }),
        row("weak", weakOnDisk),
      ];
      breakReviewer();

      await rerun();

      expect(refinementRow).toMatchObject({ status: "PARTIAL_FAILED" });
      expect(stored("uncertain").reviewedSeverity).toBeNull();
      expect(results[0].refinedSeverityCounts).toMatchObject({ HIGH: 2, INFO: 0 });
      expect(rows.map((r) => [r.id, r.visibleInReport, r.reviewerVerdict])).toEqual([
        ["uncertain", true, "UNCERTAIN"],
        ["bare", true, "UNCERTAIN"],
        ["cited", false, "CONTRADICTED"],
        ["weak", false, "UNCERTAIN"],
      ]);
    });

    it.each(["UNCERTAIN", "VERIFIED"])(
      "clears an uncited %s severity override when the old finding was already visible",
      async (reviewerVerdict) => {
        rows = [row("f1", {
          qualityStatus: "VERIFIED",
          reviewerVerdict,
          reviewerCitation: "not in the code",
          reviewedSeverity: "INFO",
        })];
        mockSendQualityPrompt.mockRejectedValue(new Error("engine down"));
        await rerun();
        expect(stored("f1")).toMatchObject({
          visibleInReport: true, reviewerVerdict: "UNCERTAIN", reviewedSeverity: null,
        });
        expect(runRow.overallGradeRefined).toBe("D");
      }
    );

    // The cited line has the signal now, so only the stored reason says "weak".
    it.each([
      ["an uncertain verdict", weakOnDisk],
      ["a verification whose backfilled citation disappeared", {
        ...verifiedWeak, reviewerCitation: "old code",
      }],
      ["a valid verification replaced by a new uncertain verdict", verifiedWeak],
      [
        "a contradiction with no citation",
        { ...byContradiction, qualityReasons: weakOnDisk.qualityReasons },
      ],
    ])("keeps deterministic weak evidence hidden after %s", async (_label, finding) => {
      rows = [row("f1", { ...finding, severity: "MEDIUM" })];

      await rerun();

      expect(reviewedIds()).toEqual(["f1"]);
      expect(stored("f1")).toMatchObject({
        visibleInReport: false,
        qualityStatus: "WEAK_EVIDENCE",
        qualityReasons: ["evidence.line_contains_signal", "reviewer.review_findings"],
        reviewerVerdict: "UNCERTAIN",
        reviewedSeverity: null,
      });
      expect(results[0].refinedSeverityCounts).toMatchObject({ MEDIUM: 0, HIGH: 0 });
      expect(runRow.overallGradeRefined).toBe("A");
    });

    it("retains a supported verification when the new call fails, except for a missing file", async () => {
      rows = [
        row("weak", { ...verifiedWeak, title: "Unsafe input", description: "Untrusted data" }),
        row("gone", { ...verifiedWeak, filePath: "src/gone.ts", codeSnippet: CITED_CODE }),
      ];
      mockSendQualityPrompt.mockRejectedValue(new Error("engine down"));

      await rerun();

      expect(reviewedIds()).toEqual(["weak"]);
      expect(stored("weak")).toMatchObject(verifiedWeak);
      expect(stored("gone")).toMatchObject({ qualityStatus: "CONTRADICTED", visibleInReport: false });
      expect(results[0].refinedSeverityCounts).toMatchObject({ HIGH: 1 });
      expect(runRow.overallGradeRefined).toBe("D");
    });

    it.each([1, null])("checks only source text in a backfill at line %s", async (lineNumber) => {
      const notice = "[... trimis trunchiat]";
      const prefix = CODE.padEnd(4000 - notice.length - 1, "x");
      const src = join(cloneBase, "fs", "project-1", "src");
      writeFileSync(join(src, "literal.ts"), prefix + "\n" + notice);
      writeFileSync(join(src, "long.ts"), prefix + "x".repeat(100));
      rows = ["literal", "long"].map((id) =>
        row(id, { codeSnippet: null, filePath: `src/${id}.ts`, lineNumber })
      );
      reviewerAnswers({ verdict: "CONTRADICTED", citation: notice });

      await rerun();

      expect(stored("literal")).toMatchObject({ reviewerVerdict: "CONTRADICTED", visibleInReport: false });
      expect(stored("long")).toMatchObject({ reviewerVerdict: "UNCERTAIN", visibleInReport: true });
    });

    it("keeps what the deterministic rules contradict", async () => {
      rows = [
        row("f1", {
          ...byContradiction,
          qualityReasons: ["reviewer.review_findings", "evidence.missing_file"],
        }),
        // No stored reason: the rules find the missing file in this rerun.
        row("f2", { ...byContradiction, filePath: "src/gone.ts" }),
      ];

      await rerun();

      expect(mockSendQualityPrompt).not.toHaveBeenCalled();
      for (const finding of rows) {
        expect(finding).toMatchObject({ visibleInReport: false, qualityStatus: "CONTRADICTED" });
      }
      expect(stored("f2").qualityReasons).toContain("evidence.missing_file");
    });

    it("keeps a duplicate hidden behind the finding it repeats", async () => {
      const duplicate = {
        auditResultId: "result-2",
        title: "Leaked value",
        severity: "MEDIUM",
        qualityStatus: "DUPLICATE",
        visibleInReport: false,
        qualityReasons: ["dedupe.cross_domain_fingerprint"],
        duplicateOfId: "primary",
        reviewerVerdict: "CONTRADICTED",
      };
      rows = [row("primary", { ...byUncertain, title: "Leaked value" }), row("copy", duplicate)];

      await rerun();

      expect(reviewedIds()).toEqual(["primary"]);
      expect(stored("primary")).toMatchObject({ visibleInReport: true, duplicateOfId: null });
      expect(stored("copy")).toMatchObject(duplicate);
    });

    it("keeps the redaction, the user's marks and the auditor's text", async () => {
      const kept = {
        status: "ACCEPTED_RISK",
        acceptedRiskId: "risk-1",
        severity: "HIGH",
        description: "The value ***REDACTED*** is leaked.",
        suggestion: "Remove it.",
        codeSnippet: CODE,
        redactionApplied: true,
      };
      rows = [row("f1", { ...byUncertain, ...kept })];

      await rerun();

      expect(stored("f1")).toMatchObject({
        ...kept,
        visibleInReport: true,
        qualityStatus: "REDACTED",
      });
    });

    it.each([
      ["OPEN", 1, "D"],
      ["RESOLVED", 1, "D"],
      ["ACCEPTED_RISK", 0, "A"],
      ["FALSE_POSITIVE", 0, "A"],
      ["FIXED", 0, "A"],
    ] as const)("respects %s when grading a reopened finding", async (status, count, grade) => {
      rows = [row("f1", { ...byUncertain, status })];
      await rerun();

      expect(stored("f1")).toMatchObject({ status, visibleInReport: true });
      expect(results[0].refinedSeverityCounts).toMatchObject({ HIGH: count });
      expect(results[0].gradeRefined).toBe(grade);
      expect(runRow.overallGradeRefined).toBe(grade);
    });

    it("stops before reopening findings when retention removed the checkout", async () => {
      rows = [row("f1", byUncertain), row("f2")];
      mockEnsureSafeClone.mockResolvedValueOnce(false);

      expect(await rerun()).toMatchObject({ status: "FAILED" });
      expect(mockRunPipeline).not.toHaveBeenCalled();
      expect(mockSendQualityPrompt).not.toHaveBeenCalled();
      expect(stored("f1")).toMatchObject(byUncertain);
      expect(stored("f2")).toMatchObject({ visibleInReport: true, qualityStatus: null });
    });

    it("changes no decision when it stops before the rules", async () => {
      rows = [row("f1", byUncertain), row("f2", byContradiction)];
      mockEnsureSafeClone.mockRejectedValue(new Error("clone rebuild failed"));

      const summary = await rerun();

      expect(summary.status).toBe("FAILED");
      expect(stored("f1")).toMatchObject(byUncertain);
      expect(stored("f2")).toMatchObject(byContradiction);
    });
  });

  it("changes nothing without a rerun", async () => {
    rows = [row("f1", byUncertain), row("f2", byContradiction)];
    const before = structuredClone({ rows, results, runRow, refinementRow });

    const summary = await refineAuditRun("run-1");

    expect(summary).toMatchObject({ status: "COMPLETED", findingsVisible: 0 });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect({ rows, results, runRow, refinementRow }).toEqual(before);
  });

  it("keeps a stored verification when scoped evidence flags the line as weak again", async () => {
    rows = [row("old", {
      ...verifiedWeak, title: "Unsafe input", description: "Untrusted data",
    })];

    await refineAuditRun("run-1", { scopeAuditResultId: "result-1" });

    expect(mockSendQualityPrompt).not.toHaveBeenCalled();
    expect(stored("old")).toMatchObject(verifiedWeak);
    expect(results[0].refinedSeverityCounts).toMatchObject({ HIGH: 1 });
    expect(runRow.overallGradeRefined).toBe("D");
  });

  it("does not open old decisions in a refinement of one domain", async () => {
    rows = [
      row("f1", { ...byUncertain, reviewedSeverity: "INFO" }),
      row("f2", byContradiction),
      row("f3", { ...byContradiction, auditResultId: "result-2" }),
      row("new"),
    ];

    await refineAuditRun("run-1", { scopeAuditResultId: "result-1" });

    expect(reviewedIds()).toEqual(["new"]);
    expect(stored("f1")).toMatchObject({ reviewedSeverity: "INFO", reviewerReason: "The old reason." });
    expect(rows.map((r) => [r.id, r.visibleInReport, r.qualityStatus, r.reviewerVerdict])).toEqual([
      ["f1", false, "WEAK_EVIDENCE", "UNCERTAIN"],
      ["f2", false, "CONTRADICTED", "CONTRADICTED"],
      ["f3", false, "CONTRADICTED", "CONTRADICTED"],
      ["new", true, "VERIFIED", "UNCERTAIN"],
    ]);
    expect(runRow).toMatchObject({ overallGradeRefined: "D" });
  });
});
