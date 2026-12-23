import { computeRunOverallGrade, readLiveResults } from "@/lib/audit/run-overall-grade";
import { isEvaluatedResult } from "@/lib/audit/run-coverage";
import { Prisma } from "@/generated/prisma";
import { ceilingGrade, cleanupEffort, emptySeverityCount } from "@/lib/findings/grade";
import { countGradeBearingByResult } from "@/lib/findings/live-counts";

/**
 * Re-score domain results after reconcile copies carry-over findings into run N
 * (these land *after* refinement's scoring phase). Visible OPEN and RESOLVED
 * findings count. Resolved copies are FIXED. A transferred mark can remove
 * the last graded finding. Recompute those domains even with no finding left.
 * Keep clean scans intact. A domain whose audit did not finish has no grade,
 * whatever findings it carries: clear any stale one.
 * Recomputes the overall grade and effort of the run from the updated domains.
 */
export async function rescoreAfterReconcile(
  tx: Prisma.TransactionClient,
  auditRunId: string,
  markedResultIds: ReadonlySet<string> = new Set()
): Promise<void> {
  const results = await readLiveResults(tx, auditRunId);
  const countsByResult = await countGradeBearingByResult(
    { auditResult: { auditRunId, deletedAt: null } },
    tx
  );

  for (const result of results) {
    if (!isEvaluatedResult(result)) {
      await tx.auditResult.update({
        where: { id: result.id },
        data: {
          gradeRefined: null, scoreRefined: null, cleanupEffort: null,
          refinedSeverityCounts: Prisma.DbNull,
        },
      });
      continue;
    }

    const counted = countsByResult[result.id];
    if (!counted && !markedResultIds.has(result.id)) continue;

    const severityCounts = counted ?? emptySeverityCount();
    const grade = ceilingGrade(severityCounts);
    const effort = cleanupEffort(severityCounts, "domain");

    await tx.auditResult.update({
      where: { id: result.id },
      data: {
        gradeRefined: grade,
        // ceiling_v1 is score-free: clear any stale numeric refined score so
        // serializers fall through to the raw score. Literal null.
        scoreRefined: null,
        cleanupEffort: effort,
        refinedSeverityCounts: severityCounts,
      },
    });
  }

  // Recompute overall from the post-reconcile domain grades.
  const { overallGradeRefined, overallCleanupEffort } = await computeRunOverallGrade(
    tx,
    auditRunId
  );
  await tx.auditRun.update({
    where: { id: auditRunId },
    data: {
      overallGradeRefined,
      overallCleanupEffort,
      gradingModel: "ceiling_v1",
    },
  });
}
