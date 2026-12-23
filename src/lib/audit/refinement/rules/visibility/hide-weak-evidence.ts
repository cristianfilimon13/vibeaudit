import type { QualityRule } from "../types";

export const hideWeakEvidenceRule: QualityRule = {
  id: "visibility.hide_weak_evidence",
  version: "1.0.0",
  phase: "visibility",
  async run(ctx) {
    let touched = 0;
    for (const finding of ctx.findings) {
      if (finding.qualityStatus !== "WEAK_EVIDENCE") continue;
      finding.visibleInReport = false;
      touched += 1;
    }
    return { ruleId: "visibility.hide_weak_evidence", phase: "visibility", findingsTouched: touched };
  },
};
