import type { QualityRule } from "../types";

export const noVisibleFindingsFloorRule: QualityRule = {
  id: "scoring.no_visible_findings_floor",
  version: "1.0.0",
  phase: "scoring",
  async run(ctx) {
    let touched = 0;
    for (const result of ctx.results) {
      if (result.domainFailed) continue;
      const visible = ctx.findings.filter(
        (finding) => finding.auditResultId === result.auditResultId && finding.visibleInReport
      );
      if (visible.length > 0) continue;
      result.refinedSeverityCounts = {
        ...(result.refinedSeverityCounts ?? {}),
        flagged: true,
        hidden: ctx.findings.filter((finding) => finding.auditResultId === result.auditResultId).length,
      };
      touched += 1;
    }
    return { ruleId: "scoring.no_visible_findings_floor", phase: "scoring", findingsTouched: touched };
  },
};
