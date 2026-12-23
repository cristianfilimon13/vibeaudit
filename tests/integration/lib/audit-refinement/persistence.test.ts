import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma";

const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

import { persistRefinement } from "@/lib/audit/refinement";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { PROMPT_VERSION } from "@/lib/audit/refinement/reviewer/prompt";
import { severityGroups } from "@tests/helpers/severity-groups";
import {
  buildContext,
  buildFinding,
  buildResult,
} from "../../../unit/lib/audit-refinement/test-helpers";

interface TxOverrides {
  // Rows returned by the run-scoped auditResult.findMany the B20 recompute issues
  // after the per-result update loop (post-update DB snapshot).
  resultRows?: Array<{
    grade: string | null;
    gradeRefined: string | null;
    domain?: "SECURITY" | "PERFORMANCE";
  }>;
  /** The domains the run planned. Null: they are the domains of its results. */
  phasePlan?: string[][] | null;
  // The findings of the run. The run-level effort reads their severity counts
  // (needs severity/reviewedSeverity). On the scoped path, recomputeGlobalCounts
  // reads the rows (needs qualityStatus etc.). Carry both shapes.
  findingRows?: Array<Record<string, unknown>>;
  existingRefinementRun?: Record<string, unknown> | null;
  // Rows the conditional run-row write matches: 0 when the run is CANCELED or
  // FAILED.
  runRowsWritten?: number;
}

function makeTx({
  resultRows = [{ grade: "A", gradeRefined: "A" }],
  phasePlan = null,
  findingRows = [],
  existingRefinementRun = null,
  runRowsWritten = 1,
}: TxOverrides = {}) {
  const fns = {
    findingUpdate: vi.fn().mockResolvedValue({}),
    findingFindMany: vi.fn().mockResolvedValue(findingRows),
    findingGroupBy: vi.fn().mockResolvedValue(
      severityGroups(
        findingRows
          .filter(({ visibleInReport }) => visibleInReport !== false)
          .map((row) => ({ auditResultId: "result-1", ...row }))
      )
    ),
    auditResultUpdate: vi.fn().mockResolvedValue({}),
    auditResultFindMany: vi.fn().mockResolvedValue(
      resultRows.map(({ domain = "SECURITY", ...row }, index) => ({
        ...row,
        id: `result-${index + 1}`,
        findingsCompleteAt: null,
        createdAt: new Date("2026-06-11T00:00:00Z"),
        auditPrompt: { domain },
      }))
    ),
    auditRunFindUnique: vi.fn().mockResolvedValue({ phasePlan }),
    auditRunUpdateMany: vi.fn().mockResolvedValue({ count: runRowsWritten }),
    refinementFindUnique: vi.fn().mockResolvedValue(existingRefinementRun),
    refinementUpsert: vi.fn().mockResolvedValue({}),
  };

  const tx = {
    finding: {
      update: fns.findingUpdate, findMany: fns.findingFindMany, groupBy: fns.findingGroupBy,
    },
    auditResult: { update: fns.auditResultUpdate, findMany: fns.auditResultFindMany },
    auditRun: { findUnique: fns.auditRunFindUnique, updateMany: fns.auditRunUpdateMany },
    auditRefinementRun: { findUnique: fns.refinementFindUnique, upsert: fns.refinementUpsert },
  };

  mockTransaction.mockImplementation(
    async (callback: (tx: Record<string, unknown>) => Promise<unknown>) => callback(tx)
  );

  return fns;
}

describe("persistRefinement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("merges scoped rescan summary, recomputes run-level fields and global counts from DB", async () => {
    const visibleRow = {
      qualityStatus: "VERIFIED",
      visibleInReport: true,
      redactionApplied: false,
      sourceMetadata: null,
      duplicateGroupKey: null,
      duplicateOfId: null,
      severity: "HIGH",
      reviewedSeverity: null,
    };
    const hiddenRow = (qualityStatus: string) => ({
      qualityStatus,
      visibleInReport: false,
      redactionApplied: false,
      sourceMetadata: null,
      duplicateGroupKey: null,
      duplicateOfId: null,
      severity: "HIGH",
      reviewedSeverity: null,
    });
    const fns = makeTx({
      // Post-update DB snapshot for the B20 recompute: the scoped result landed gradeRefined "E".
      resultRows: [{ grade: "B", gradeRefined: "E" }],
      // 5 visible HIGH, 3 hidden; 1 CONTRADICTED + 2 WEAK_EVIDENCE → hallucinationRate 3/8.
      findingRows: [
        ...Array.from({ length: 5 }, () => ({ ...visibleRow })),
        hiddenRow("CONTRADICTED"),
        hiddenRow("WEAK_EVIDENCE"),
        hiddenRow("WEAK_EVIDENCE"),
      ],
      existingRefinementRun: {
        findingsInput: 8,
        findingsVisible: 5,
        findingsHidden: 3,
        findingsRedacted: 1,
        findingsContradicted: 1,
        findingsWeakEvidence: 2,
        findingsAbsenceClaim: 1,
        findingsDuplicateCrossDomain: 1,
        reviewerCallsCount: 4,
        reviewerCallsFailed: 1,
        reviewerCostUsd: "0.125",
        summary: { scopedRescans: ["result-old"] },
      },
    });

    const context = buildContext({
      findings: [
        buildFinding({
          id: "finding-1",
          auditResultId: "result-1",
          visibleInReport: false,
          qualityStatus: "CONTRADICTED",
        }),
      ],
      results: [
        buildResult({
          auditResultId: "result-1",
          grade: "B",
          gradeRefined: "E",
          cleanupEffort: "S",
          score: 80,
          refinedSeverityCounts: { HIGH: 1 },
        }),
      ],
      telemetry: {
        ...buildContext().telemetry,
        reviewerCallsCount: 2,
        reviewerCallsFailed: 1,
        reviewerCostUsd: "0.050",
        summary: {
          overallGradeRefined: "E",
          overallCleanupEffort: "M",
          gradingModel: "ceiling_v1",
        },
      },
    });

    await persistRefinement(
      "run-1",
      { context, outcomes: [] },
      "COMPLETED",
      null,
      "result-1"
    );

    // Raw fields must NOT be written by persistence — invariant.
    const updateCall = fns.findingUpdate.mock.calls[0]?.[0]?.data;
    expect(updateCall).toBeDefined();
    expect(updateCall.description).toBeUndefined();
    expect(updateCall.suggestion).toBeUndefined();
    expect(updateCall.codeSnippet).toBeUndefined();

    // B20: run-level fields recomputed from the DB snapshot, not telemetry.summary.
    // overallGradeRefined = worstGrade(["E"]) = "E"; cleanupEffort over 5 visible
    // HIGH = "S"; gradingModel literal "ceiling_v1".
    expect(fns.auditRunUpdateMany).toHaveBeenCalledWith({
      where: { id: "run-1", status: { notIn: ["CANCELED", "FAILED"] } },
      data: {
        overallGradeRefined: "E",
        overallCleanupEffort: "S",
        gradingModel: "ceiling_v1",
      },
    });

    // D4: the run-level recompute always queries the whole run, never the scoped result.
    expect(fns.auditResultFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { auditRunId: "run-1", deletedAt: null } })
    );

    expect(fns.refinementUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ reviewerPromptVersion: PROMPT_VERSION }),
        update: expect.objectContaining({
          findingsInput: 8,
          findingsVisible: 5,
          findingsHidden: 3,
          reviewerPromptVersion: PROMPT_VERSION,
          reviewerCallsCount: 6,
          reviewerCallsFailed: 2,
          summary: expect.anything(),
        }),
      })
    );

    const upsertPayload = fns.refinementUpsert.mock.calls[0][0];
    expect(upsertPayload.update.summary).toBeTruthy();
    expect(upsertPayload.update.hallucinationRate.toString()).toBe("0.375");
    // Global counts sourced from recomputeGlobalCounts (run-scoped finding.findMany).
    expect(fns.findingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { auditResult: { auditRunId: "run-1" }, deletedAt: null },
      })
    );
  });

  describe("the reviewer stop flags of an earlier refinement", () => {
    const staleSummary = {
      scopedRescans: ["result-old"],
      reviewerCallCapReached: true,
      reviewerCallCapSkippedFindings: 12,
      reviewerBudgetExhausted: true,
      reviewerBudgetSkippedFindings: 3,
    };
    const staleFlags = [
      "reviewerCallCapReached",
      "reviewerCallCapSkippedFindings",
      "reviewerBudgetExhausted",
      "reviewerBudgetSkippedFindings",
    ];
    // This refinement reviewed every finding: its summary sets no stop flag.
    const cleanContext = () =>
      buildContext({
        findings: [buildFinding({ id: "finding-1", auditResultId: "result-1" })],
        results: [buildResult({ auditResultId: "result-1" })],
        telemetry: {
          ...buildContext().telemetry,
          summary: { overallGradeRefined: "A", gradingModel: "ceiling_v1" },
        },
      });

    it("are dropped by a full rerun that did not stop", async () => {
      const fns = makeTx({ existingRefinementRun: { summary: staleSummary } });

      await persistRefinement("run-1", { context: cleanContext(), outcomes: [] }, "COMPLETED");

      const summary = fns.refinementUpsert.mock.calls[0][0].update.summary;
      for (const flag of staleFlags) expect(summary).not.toHaveProperty(flag);
      expect(summary).toMatchObject({ overallGradeRefined: "A", scopedRescans: ["result-old"] });
    });

    it("are kept by a rerun of one domain: the other domains still stopped", async () => {
      const fns = makeTx({ existingRefinementRun: { summary: staleSummary } });

      await persistRefinement(
        "run-1",
        { context: cleanContext(), outcomes: [] },
        "COMPLETED",
        null,
        "result-1"
      );

      const summary = fns.refinementUpsert.mock.calls[0][0].update.summary;
      expect(summary).toMatchObject({
        reviewerCallCapReached: true,
        reviewerCallCapSkippedFindings: 12,
        reviewerBudgetExhausted: true,
        reviewerBudgetSkippedFindings: 3,
      });
    });
  });

  it("recomputes the run grade from DB on the FAILED path instead of nulling it (B20)", async () => {
    // FAILED path: index.ts calls persistRefinement with an unmutated context whose
    // telemetry.summary is still null. The recompute must read the persisted grade
    // ("B") rather than write null and wipe the run's grade.
    const fns = makeTx({
      resultRows: [{ grade: "B", gradeRefined: "B" }],
      findingRows: [{ severity: "MEDIUM", reviewedSeverity: null, visibleInReport: true }],
    });

    const context = buildContext({
      findings: [buildFinding({ id: "finding-1", auditResultId: "result-1" })],
      results: [buildResult({ auditResultId: "result-1", grade: "B", gradeRefined: "B" })],
      telemetry: { ...buildContext().telemetry, summary: null },
    });

    await persistRefinement("run-1", { context, outcomes: [] }, "FAILED", "boom");

    expect(fns.auditRunUpdateMany).toHaveBeenCalledTimes(1);
    const runData = fns.auditRunUpdateMany.mock.calls[0][0].data;
    // Grade survives the failure — recomputed from persisted state, never null.
    expect(runData.overallGradeRefined).toBe("B");
    expect(runData.overallGradeRefined).not.toBeNull();
    // gradingModel is the literal "ceiling_v1" (D5), not telemetry-derived (was the null source).
    expect(runData.gradingModel).toBe("ceiling_v1");
    expect(runData.overallCleanupEffort).not.toBeNull();
  });

  describe("a domain whose audit did not finish", () => {
    const partialRun = {
      resultRows: [
        { grade: "B", gradeRefined: "B" },
        { grade: null, gradeRefined: null, domain: "PERFORMANCE" as const },
      ],
      findingRows: [{ severity: "HIGH", reviewedSeverity: null, visibleInReport: true }],
    };
    const partialContext = (summary: Record<string, unknown> | null) =>
      buildContext({
        findings: [buildFinding({ id: "finding-1", auditResultId: "result-2" })],
        results: [
          buildResult({ auditResultId: "result-1", gradeRefined: "B" }),
          buildResult({
            auditResultId: "result-2",
            domainFailed: true,
            grade: null,
            // Left by an older rule: the grade of the static finding alone.
            gradeRefined: "D",
            scoreRefined: 60,
            cleanupEffort: "S",
            refinedSeverityCounts: { HIGH: 1 },
          }),
        ],
        telemetry: { ...buildContext().telemetry, summary },
      });

    it.each(["COMPLETED", "FAILED"] as const)(
      "is written without a grade, and so is the run, on the %s path",
      async (status) => {
        const fns = makeTx(partialRun);

        await persistRefinement("run-1", { context: partialContext(null), outcomes: [] }, status);

        expect(fns.auditResultUpdate).toHaveBeenCalledWith({
          where: { id: "result-2" },
          data: expect.objectContaining({
            gradeRefined: null,
            scoreRefined: null,
            cleanupEffort: null,
            refinedSeverityCounts: Prisma.DbNull,
          }),
        });
        expect(fns.auditRunUpdateMany.mock.calls[0][0].data).toEqual({
          overallGradeRefined: null,
          overallCleanupEffort: null,
          gradingModel: "ceiling_v1",
        });
      }
    );

    it("leaves no overall grade in the telemetry", async () => {
      const fns = makeTx(partialRun);
      const context = partialContext({ overallGradeRefined: "B", overallCleanupEffort: "XS" });

      await persistRefinement("run-1", { context, outcomes: [] }, "COMPLETED");

      expect(fns.refinementUpsert.mock.calls[0][0].update.summary).toMatchObject({
        overallGradeRefined: null,
        overallCleanupEffort: null,
      });
    });

    it("replaces the overall values of an earlier refinement when the new one fails", async () => {
      const fns = makeTx({
        ...partialRun,
        existingRefinementRun: {
          summary: { overallGradeRefined: "A", overallCleanupEffort: "XS", kept: true },
        },
      });

      await persistRefinement(
        "run-1",
        { context: partialContext(null), outcomes: [] },
        "FAILED",
        "boom"
      );

      expect(fns.refinementUpsert.mock.calls[0][0].update.summary).toEqual({
        overallGradeRefined: null,
        overallCleanupEffort: null,
        kept: true,
      });
    });

    it("counts as missing when the run planned it and it has no result", async () => {
      const fns = makeTx({
        resultRows: [{ grade: "B", gradeRefined: "B" }],
        phasePlan: [["SECURITY"], ["PERFORMANCE"]],
      });
      const context = buildContext({ results: [buildResult({ gradeRefined: "B" })] });

      await persistRefinement("run-1", { context, outcomes: [] }, "COMPLETED");

      expect(fns.auditRunUpdateMany.mock.calls[0][0].data).toMatchObject({
        overallGradeRefined: null,
        overallCleanupEffort: null,
      });
    });
  });

  it("throws AuditCanceledError and writes no refinement run when the run row is terminal", async () => {
    const fns = makeTx({ runRowsWritten: 0 });

    const context = buildContext({
      findings: [buildFinding({ id: "finding-1", auditResultId: "result-1" })],
      results: [buildResult({ auditResultId: "result-1" })],
    });

    await expect(
      persistRefinement("run-1", { context, outcomes: [] }, "COMPLETED")
    ).rejects.toBeInstanceOf(AuditCanceledError);
    // The throw inside the transaction callback is what rolls back the finding
    // and result writes; the refinement run row is never reached.
    expect(fns.refinementUpsert).not.toHaveBeenCalled();
  });

  it("clears scoreRefined to null on the per-result update (B19)", async () => {
    const fns = makeTx({
      resultRows: [{ grade: "A", gradeRefined: "A" }],
      findingRows: [],
    });

    const context = buildContext({
      findings: [buildFinding({ id: "finding-1", auditResultId: "result-1" })],
      // A pre-existing numeric refined score that must be cleared.
      results: [buildResult({ auditResultId: "result-1", scoreRefined: 91 })],
    });

    await persistRefinement("run-1", { context, outcomes: [] }, "COMPLETED");

    expect(fns.auditResultUpdate).toHaveBeenCalledTimes(1);
    const resultData = fns.auditResultUpdate.mock.calls[0][0].data;
    expect(resultData.scoreRefined).toBeNull();
  });

  it("keeps scoreRefined null when persistence runs twice (idempotent, B19)", async () => {
    const context = buildContext({
      findings: [buildFinding({ id: "finding-1", auditResultId: "result-1" })],
      results: [buildResult({ auditResultId: "result-1", scoreRefined: 91 })],
    });

    const first = makeTx({ resultRows: [{ grade: "A", gradeRefined: "A" }], findingRows: [] });
    await persistRefinement("run-1", { context, outcomes: [] }, "COMPLETED");
    expect(first.auditResultUpdate.mock.calls[0][0].data.scoreRefined).toBeNull();

    const second = makeTx({ resultRows: [{ grade: "A", gradeRefined: "A" }], findingRows: [] });
    await persistRefinement("run-1", { context, outcomes: [] }, "COMPLETED");
    expect(second.auditResultUpdate.mock.calls[0][0].data.scoreRefined).toBeNull();
  });
});
