import {
  aggregateCounts,
  ceilingGrade,
  cleanupEffort,
} from "@/lib/findings/grade";
import { isGradeBearing } from "@/lib/findings/live-grade";
import type { QualityRule } from "../types";

export const recalculateDomainRule: QualityRule = {
  id: "scoring.recalculate_domain",
  version: "2.0.0",
  phase: "scoring",
  async run(ctx) {
    for (const result of ctx.results) {
      // Static and carried-over findings do not stand for an audit that did not
      // finish: the domain keeps them, without a grade.
      if (result.domainFailed) {
        result.gradeRefined = null;
        result.scoreRefined = null;
        result.cleanupEffort = null;
        result.refinedSeverityCounts = null;
        continue;
      }
      const gradeBearing = ctx.findings.filter(
        (finding) => finding.auditResultId === result.auditResultId && isGradeBearing(finding)
      );
      const severityCounts = aggregateCounts(gradeBearing);
      result.refinedSeverityCounts = severityCounts;
      result.gradeRefined = ceilingGrade(severityCounts);
      result.cleanupEffort = cleanupEffort(severityCounts, "domain");
      result.scoreRefined = null;
    }

    return {
      ruleId: "scoring.recalculate_domain",
      phase: "scoring",
      findingsTouched: ctx.results.length,
    };
  },
};
