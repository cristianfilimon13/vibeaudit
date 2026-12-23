import { Prisma } from "@/generated/prisma";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import type { PublicFailureText } from "@/lib/audit/failure-text";
import { computeRunOverallGrade } from "@/lib/audit/run-overall-grade";
import { WRITE_CLOSED_STATUSES } from "@/lib/audit/run-statuses";
import { getQualityModel } from "@/lib/audit/models";
import { prisma } from "@/lib/prisma";

import { PROMPT_VERSION } from "./reviewer/prompt";
import { RULES_VERSION } from "./rules/registry";
import { recalculateDomainRule } from "./rules/scoring/recalculate-domain";
import { noVisibleFindingsFloorRule } from "./rules/scoring/no-visible-findings-floor";
import { recalculateOverallRule } from "./rules/scoring/recalculate-overall";
import { computeCounts, computeHallucinationRate } from "./telemetry";
import type { PipelineResult } from "./pipeline";
import type { RefinedFindingState } from "./rules/types";

// Persist finding updates in chunks so a 500-finding run doesn't issue 500
// sequential awaits inside an interactive Prisma transaction.
const FINDING_UPDATE_CHUNK_SIZE = 10;

// Everything below runs in ONE interactive transaction, and it has to: refinement
// state is all-or-nothing across findings, results and the run row — a partial
// write leaves a run whose grade disagrees with its own findings. So the ceiling
// that has to move is the deadline, not the atomicity.
//
// Prisma defaults to 5s, which this never fit and never announced: the chunking
// above bounds how many updates are in flight, not how many round-trips happen,
// so the total grows with the finding count regardless. An internal reference
// run (150 findings / 16 domains) needed 5948ms and died at finding.update,
// dropping the whole run back to unrefined output while still reporting success.
//
// 60s is ~1700 findings at the ~35ms/round-trip that failure implies — an order
// of magnitude over a normal run, and deliberately still finite: past that this
// must fail loudly rather than half-write.
const REFINEMENT_TX_TIMEOUT_MS = 60_000;

export async function persistRefinement(
  auditRunId: string,
  pipeline: PipelineResult,
  status: "COMPLETED" | "PARTIAL_FAILED" | "FAILED",
  errorMessage?: PublicFailureText | null,
  scopeAuditResultId?: string
) {
  await prisma.$transaction(async (tx) => {
    const existingRefinementRun = await tx.auditRefinementRun.findUnique({
      where: { auditRunId },
      select: {
        findingsInput: true,
        findingsVisible: true,
        findingsHidden: true,
        findingsRedacted: true,
        findingsContradicted: true,
        findingsWeakEvidence: true,
        findingsAbsenceClaim: true,
        findingsDuplicateCrossDomain: true,
        reviewerCallsCount: true,
        reviewerCallsFailed: true,
        reviewerCostUsd: true,
        summary: true,
      },
    });

    // Raw-immutability invariant: description / codeSnippet / suggestion are
    // NEVER written here. The text columns stay byte-identical to what the
    // auditor emitted — except detected secrets, which are already redacted in
    // place at the parse boundary, before refinement ever runs.
    let triageChanged = false;
    for (let i = 0; i < pipeline.context.findings.length; i += FINDING_UPDATE_CHUNK_SIZE) {
      const chunk = pipeline.context.findings.slice(i, i + FINDING_UPDATE_CHUNK_SIZE);
      const updated = await Promise.all(
        chunk.map((finding) =>
          tx.finding.update({
            where: { id: finding.id },
            select: { status: true },
            data: {
              filePath: finding.filePath,
              lineNumber: finding.lineNumber,
              sourceMetadata: toJson(finding.sourceMetadata),
              qualityStatus: finding.qualityStatus,
              visibleInReport: finding.visibleInReport,
              qualityReasons: toJson(finding.qualityReasons),
              redactionApplied: finding.redactionApplied,
              duplicateGroupKey: finding.duplicateGroupKey,
              duplicateOfId: finding.duplicateOfId,
              reviewedSeverity: finding.reviewedSeverity,
              reviewerVerdict: finding.reviewerVerdict,
              reviewerReason: finding.reviewerReason,
              reviewerCitation: finding.reviewerCitation,
            },
          })
        )
      );
      // Triage can change while the reviewer runs. The writes lock these
      // rows through commit and return their current status at no extra I/O.
      updated.forEach(({ status }, index) => {
        if (chunk[index].status !== status) {
          chunk[index].status = status;
          triageChanged = true;
        }
      });
    }
    if (triageChanged && status !== "FAILED") {
      await recalculateDomainRule.run(pipeline.context);
      await noVisibleFindingsFloorRule.run(pipeline.context);
      await recalculateOverallRule.run(pipeline.context);
    }

    for (const result of pipeline.context.results) {
      if (scopeAuditResultId && result.auditResultId !== scopeAuditResultId) continue;
      const hiddenCount = pipeline.context.findings.filter(
        (finding) => finding.auditResultId === result.auditResultId && !finding.visibleInReport
      ).length;
      await tx.auditResult.update({
        where: { id: result.auditResultId },
        data: {
          markdownRefined: result.markdownRefined ?? result.markdownRaw,
          // A domain whose audit did not finish has no grade. Said here too: on
          // the FAILED path no rule ran, and the context holds the stored values.
          gradeRefined: result.domainFailed ? null : result.gradeRefined,
          // ceiling_v1 is score-free: clear any pre-existing numeric refined
          // score so serializers (scoreRefined ?? score) fall through to the
          // raw score instead of leaking a stale number. Literal null, not
          // result.scoreRefined — explicit intent independent of the in-memory
          // rule still nulling it.
          scoreRefined: null,
          cleanupEffort: result.domainFailed ? null : result.cleanupEffort,
          refinedSeverityCounts: result.domainFailed
            ? Prisma.DbNull
            : toJson({ ...(result.refinedSeverityCounts ?? {}), hidden: hiddenCount }),
          refinedAt: new Date(),
        },
      });
    }

    // Run-level canonical fields are recomputed from the just-persisted DB
    // state — never derived from telemetry.summary, which stays null on
    // the FAILED path (index.ts passes an unmutated context) and would wipe a
    // previously valid grade with an unconditional null write. The recompute
    // runs *after* the per-result update loop so it reads the fresh
    // gradeRefined values. Always scoped to the whole run (auditRunId), even on
    // a scoped rescan, because the run grade is the ceiling over every domain —
    // not just the rescanned slice.
    const { overallGradeRefined, overallCleanupEffort } = await computeRunOverallGrade(
      tx,
      auditRunId
    );

    // A canceled or failed run is terminal: refinement persists nothing on it.
    // The run-row write is the guard. When a cancel committed first it matches
    // no row, and the throw rolls back every write above. When this write lands
    // first, it holds the row lock and the cancel waits for the commit.
    // COMPLETED stays writable for re-runs.
    const runWrite = await tx.auditRun.updateMany({
      where: { id: auditRunId, status: { notIn: [...WRITE_CLOSED_STATUSES] } },
      data: { overallGradeRefined, overallCleanupEffort, gradingModel: "ceiling_v1" },
    });
    if (runWrite.count === 0) throw new AuditCanceledError();

    // Per-finding counts: for scoped rescans the pipeline only mutated findings
    // for one auditResult, so the global counts must be recomputed from the
    // post-update DB state (otherwise rescans never bump findingsContradicted
    // etc. and admin telemetry drifts from reality).
    const mergedCounts = scopeAuditResultId
      ? await recomputeGlobalCounts(tx, auditRunId)
      : computeCounts(pipeline.context.findings);

    // The scoring rule graded only the results it had in memory, and on the
    // FAILED path it did not run. The telemetry shows the two values stored on
    // the run, not the ones of an earlier refinement.
    const summary = {
      ...pipeline.context.telemetry.summary,
      overallGradeRefined,
      overallCleanupEffort,
    };
    const mergedSummary = mergeSummary(
      existingRefinementRun?.summary ?? null,
      summary,
      scopeAuditResultId
    );
    const reviewerCallsCount = scopeAuditResultId
      ? (existingRefinementRun?.reviewerCallsCount ?? 0) +
        pipeline.context.telemetry.reviewerCallsCount
      : pipeline.context.telemetry.reviewerCallsCount;
    const reviewerCallsFailed = scopeAuditResultId
      ? (existingRefinementRun?.reviewerCallsFailed ?? 0) +
        pipeline.context.telemetry.reviewerCallsFailed
      : pipeline.context.telemetry.reviewerCallsFailed;
    const reviewerCostUsd = scopeAuditResultId
      ? new Prisma.Decimal(existingRefinementRun?.reviewerCostUsd ?? 0).plus(
          pipeline.context.telemetry.reviewerCostUsd
        )
      : new Prisma.Decimal(pipeline.context.telemetry.reviewerCostUsd);

    await tx.auditRefinementRun.upsert({
      where: { auditRunId },
      create: {
        auditRunId,
        status,
        startedAt: new Date(),
        completedAt: new Date(),
        rulesVersion: RULES_VERSION,
        reviewerModelVersion: getQualityModel(),
        reviewerPromptVersion: PROMPT_VERSION,
        reviewerCostUsd,
        hallucinationRate: computeHallucinationRate(mergedCounts),
        errorMessage: errorMessage ?? undefined,
        summary: toJson(mergedSummary),
        ...mergedCounts,
        reviewerCallsCount,
        reviewerCallsFailed,
      },
      update: {
        status,
        completedAt: new Date(),
        reviewerPromptVersion: PROMPT_VERSION,
        reviewerCostUsd,
        hallucinationRate: computeHallucinationRate(mergedCounts),
        errorMessage: errorMessage ?? undefined,
        summary: toJson(mergedSummary),
        ...mergedCounts,
        reviewerCallsCount,
        reviewerCallsFailed,
      },
    });
  }, { timeout: REFINEMENT_TX_TIMEOUT_MS });
}

async function recomputeGlobalCounts(
  tx: Prisma.TransactionClient,
  auditRunId: string
): Promise<ReturnType<typeof computeCounts>> {
  // After scoped-rescan writes, pull the up-to-date quality state from DB
  // (not the in-memory pipeline context, which only knows about one result).
  const rows = await tx.finding.findMany({
    where: { auditResult: { auditRunId }, deletedAt: null },
    select: {
      qualityStatus: true,
      visibleInReport: true,
      redactionApplied: true,
      sourceMetadata: true,
      duplicateGroupKey: true,
      duplicateOfId: true,
    },
  });
  const synthetic: Pick<
    RefinedFindingState,
    | "qualityStatus"
    | "visibleInReport"
    | "redactionApplied"
    | "sourceMetadata"
    | "duplicateGroupKey"
    | "duplicateOfId"
  >[] = rows.map((row) => ({
    qualityStatus: row.qualityStatus,
    visibleInReport: row.visibleInReport,
    redactionApplied: row.redactionApplied,
    sourceMetadata:
      row.sourceMetadata && typeof row.sourceMetadata === "object"
        ? (row.sourceMetadata as Record<string, unknown>)
        : null,
    duplicateGroupKey: row.duplicateGroupKey,
    duplicateOfId: row.duplicateOfId,
  }));
  return computeCounts(synthetic as RefinedFindingState[]);
}

/**
 * The summary keys that say the reviewer stopped before the last finding. The
 * review step sets them only when it stops, so a full rerun that reviewed every
 * finding must not inherit them from the refinement it replaces.
 */
const REVIEWER_STOP_SUMMARY_KEYS = [
  "reviewerCallCapReached",
  "reviewerCallCapSkippedFindings",
  "reviewerBudgetExhausted",
  "reviewerBudgetSkippedFindings",
] as const;

function mergeSummary(
  existingSummary: Prisma.JsonValue | null,
  nextSummary: Record<string, unknown>,
  scopeAuditResultId?: string
) {
  const existing =
    existingSummary && typeof existingSummary === "object"
      ? { ...(existingSummary as Record<string, unknown>) }
      : {};
  // A rerun of one domain keeps the flags: the other domains still stopped.
  if (!scopeAuditResultId) {
    for (const key of REVIEWER_STOP_SUMMARY_KEYS) delete existing[key];
  }
  const scopedRescans = Array.isArray(existing.scopedRescans)
    ? [...new Set([...existing.scopedRescans, ...(scopeAuditResultId ? [scopeAuditResultId] : [])])]
    : scopeAuditResultId
      ? [scopeAuditResultId]
      : undefined;

  return {
    ...existing,
    ...nextSummary,
    ...(scopedRescans ? { scopedRescans } : {}),
  };
}

function toJson(
  value: unknown
): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  if (value === undefined || value === null) return Prisma.JsonNull;
  return JSON.parse(JSON.stringify(value));
}
