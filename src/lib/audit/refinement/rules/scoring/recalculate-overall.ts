import {
  aggregateCounts,
  cleanupEffort,
  worstGrade,
} from "@/lib/findings/grade";
import { isGradeBearing } from "@/lib/findings/live-grade";
import type { QualityRule } from "../types";

// Writes overallGradeRefined and overallCleanupEffort into telemetry.summary as
// the in-memory snapshot of this pass. The snapshot is not authoritative: it
// cannot see a planned domain without a result, and a scoped rescan sees one
// domain. persistence.ts computes both values from the DB after the per-result
// updates land, stores them on the run, and puts the same two values into the
// summary, so admin telemetry never shows a grade that the run does not have.
export const recalculateOverallRule: QualityRule = {
  id: "scoring.recalculate_overall",
  version: "2.0.0",
  phase: "scoring",
  async run(ctx) {
    const overallCounts = aggregateCounts(ctx.findings.filter(isGradeBearing));
    ctx.telemetry.summary = {
      ...(ctx.telemetry.summary ?? {}),
      overallGradeRefined: worstGrade(
        ctx.results.map((result) => result.gradeRefined ?? result.grade)
      ),
      overallCleanupEffort: cleanupEffort(overallCounts, "overall"),
      gradingModel: "ceiling_v1",
    };
    return {
      ruleId: "scoring.recalculate_overall",
      phase: "scoring",
      findingsTouched: ctx.results.length,
    };
  },
};
