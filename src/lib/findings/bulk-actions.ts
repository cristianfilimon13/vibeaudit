import { FindingStatus, type Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import type { RescanEvidence, RescanResult } from "@/lib/audit/rescan";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import { mergeRecheckMeta, type RecheckMeta } from "@/lib/findings/recheck-meta";

type BulkActionsDb = Pick<Prisma.TransactionClient, "finding">;

export const FINDING_STATUS_VALUES = [
  FindingStatus.OPEN,
  FindingStatus.RESOLVED,
  FindingStatus.FIXED,
  FindingStatus.ACCEPTED_RISK,
  FindingStatus.FALSE_POSITIVE,
] as const;

export type FindingStatusCounts = Record<FindingStatus, number>;

export interface FindingStatusSummary {
  visibleByStatus: FindingStatusCounts;
  eligible: {
    markAllAsResolved: number;
    recheckResolved: number;
  };
}

export interface VerificationTarget {
  id: string;
  /** Current sourceMetadata, so the recheck blob merges without clobbering redactedFields. */
  sourceMetadata?: unknown;
  /**
   * The status read when the finding was fetched. The verdict is written only
   * while the row still holds it, so a mark set during the check stays. Wins
   * over the run-level `expectedStatus`.
   */
  expectedStatus?: FindingStatus;
}

export interface ApplyVerificationInput {
  runId: string;
  findings: VerificationTarget[];
  results: RescanResult[];
  /** The status every finding must still hold, unless the finding names its own. */
  expectedStatus?: FindingStatus;
  /** Records re-check provenance in the persisted recheck blob. */
  trigger: RecheckMeta["trigger"];
  now?: Date;
  /** Aborts when the caller may no longer store the verdicts: nothing is stored. */
  signal?: AbortSignal;
}

export interface VerificationApplySummary {
  checked: number;
  verified: number;
  regressed: number;
  partial: number;
  skipped: number;
  /** Checks that gave no verdict. These findings keep their status. */
  failed: number;
  summary: FindingStatusSummary;
}

function emptyStatusCounts(): FindingStatusCounts {
  return {
    [FindingStatus.OPEN]: 0,
    [FindingStatus.RESOLVED]: 0,
    [FindingStatus.FIXED]: 0,
    [FindingStatus.ACCEPTED_RISK]: 0,
    [FindingStatus.FALSE_POSITIVE]: 0,
  };
}

export async function getFindingStatusSummary(
  runId: string,
  db: BulkActionsDb = prisma
): Promise<FindingStatusSummary> {
  const rows = await db.finding.groupBy({
    by: ["status"],
    where: {
      auditResult: { auditRunId: runId },
      visibleInReport: true,
      deletedAt: null, // Superseded soft-deleted findings must not inflate counts
    },
    _count: { _all: true },
  });

  const visibleByStatus = emptyStatusCounts();
  for (const row of rows) {
    visibleByStatus[row.status] = row._count._all;
  }

  return {
    visibleByStatus,
    eligible: {
      markAllAsResolved: visibleByStatus[FindingStatus.OPEN],
      recheckResolved: visibleByStatus[FindingStatus.RESOLVED],
    },
  };
}

export async function markVisibleOpenFindingsResolved(
  runId: string,
  now = new Date()
): Promise<{ updated: number; summary: FindingStatusSummary }> {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.finding.updateMany({
      where: {
        status: FindingStatus.OPEN,
        visibleInReport: true,
        deletedAt: null, // Never mutate soft-deleted findings
        auditResult: { auditRunId: runId },
      },
      data: {
        status: FindingStatus.RESOLVED,
        acceptedRiskId: null,
        markMovedFromId: null,
        resolvedAt: now,
      },
    });

    return {
      updated: updated.count,
      summary: await getFindingStatusSummary(runId, tx),
    };
  });
}

/**
 * The re-check model cites code read verbatim from disk (un-redacted),
 * so a STILL_PRESENT verdict on a hardcoded-secret finding quotes the secret
 * itself. Redact the quote before it lands in `sourceMetadata.recheck`: secrets
 * are never stored in cleartext, and the findings list of the report shows that
 * blob. The file path + line are navigation aids, not secrets, so they pass
 * through.
 */
function redactEvidence(evidence: RescanEvidence | null): RescanEvidence | null {
  if (!evidence) return null;
  return { ...evidence, quote: redactSecrets(evidence.quote).value ?? evidence.quote };
}

export async function applyVerificationResults({
  runId,
  findings,
  results,
  expectedStatus,
  trigger,
  now = new Date(),
  signal,
}: ApplyVerificationInput): Promise<VerificationApplySummary> {
  const resultMap = new Map(results.map((result) => [result.findingId, result]));

  return prisma.$transaction(async (tx) => {
    let verified = 0;
    let regressed = 0;
    let partial = 0;
    let skipped = 0;
    let failed = 0;

    for (const finding of findings) {
      const expected = finding.expectedStatus ?? expectedStatus;
      // FIXED is a locked terminal state: no verdict reopens or rewrites it.
      if (expected === FindingStatus.FIXED) {
        skipped++;
        continue;
      }
      const result = resultMap.get(finding.id);
      const verdict = result?.verdict ?? "STILL_PRESENT";
      const fixed = verdict === "FIXED";
      const checkFailed = result?.failed === true;

      // Persist verdict context alongside the status transition. The honest
      // cross-file note applies to any verdict other than FIXED. A failed check
      // has no verdict, so it gets no note.
      const recheck: RecheckMeta = {
        verdict,
        evidence: redactEvidence(result?.evidence ?? null),
        // The model's rationale, or the cause of a failed check.
        reasoning: result?.reasoning ?? "",
        note: !fixed && !checkFailed,
        at: now.toISOString(),
        trigger,
        ...(checkFailed ? { failed: true as const } : {}),
      };
      const sourceMetadata = mergeRecheckMeta(finding.sourceMetadata, recheck);

      const updated = await tx.finding.updateMany({
        where: {
          id: finding.id,
          deletedAt: null, // Never mutate soft-deleted findings
          auditResult: { auditRunId: runId },
          ...(expected ? { status: expected } : { status: { not: FindingStatus.FIXED } }),
        },
        // A failed check verified nothing: it records why, and the status stays.
        data: checkFailed
          ? { sourceMetadata }
          : fixed
            ? {
                status: FindingStatus.FIXED,
                acceptedRiskId: null,
                markMovedFromId: null,
                resolvedAt: now,
                sourceMetadata,
              }
            : {
                status: FindingStatus.OPEN,
                acceptedRiskId: null,
                markMovedFromId: null,
                resolvedAt: null,
                sourceMetadata,
              },
      });

      if (updated.count === 0) {
        skipped++;
        continue;
      }

      if (checkFailed) {
        failed++;
      } else if (fixed) {
        verified++;
      } else if (verdict === "PARTIALLY_FIXED") {
        partial++;
      } else {
        regressed++;
      }
    }

    const summary = await getFindingStatusSummary(runId, tx);
    // The last step before the commit: a throw here rolls every update back.
    signal?.throwIfAborted();

    return {
      checked: findings.length,
      verified,
      regressed,
      partial,
      skipped,
      failed,
      summary,
    };
  });
}
