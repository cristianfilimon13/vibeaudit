import type { QualityRule } from "../types";

export const hideContradictedRule: QualityRule = {
  id: "visibility.hide_contradicted",
  version: "1.0.0",
  phase: "visibility",
  async run(ctx) {
    let touched = 0;
    for (const finding of ctx.findings) {
      if (finding.qualityStatus !== "CONTRADICTED") continue;
      finding.visibleInReport = false;
      touched += 1;
    }
    return { ruleId: "visibility.hide_contradicted", phase: "visibility", findingsTouched: touched };
  },
};
