import type { QualityRule } from "../types";

export const keepVerifiedRule: QualityRule = {
  id: "visibility.keep_verified",
  version: "1.0.0",
  phase: "visibility",
  async run(ctx) {
    let touched = 0;
    for (const finding of ctx.findings) {
      if (finding.duplicateOfId) continue;
      // keep_redacted owns redacted findings — don't relabel them VERIFIED.
      if (finding.redactionApplied) continue;
      if (finding.qualityStatus == null || finding.qualityStatus === "VERIFIED") {
        finding.qualityStatus = finding.qualityStatus ?? "VERIFIED";
        finding.visibleInReport = true;
        touched += 1;
      }
    }
    return { ruleId: "visibility.keep_verified", phase: "visibility", findingsTouched: touched };
  },
};
