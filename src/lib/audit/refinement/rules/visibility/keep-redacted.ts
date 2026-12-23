import type { QualityRule } from "../types";

export const keepRedactedRule: QualityRule = {
  id: "visibility.keep_redacted",
  version: "1.0.0",
  phase: "visibility",
  async run(ctx) {
    let touched = 0;
    for (const finding of ctx.findings) {
      if (!finding.redactionApplied) continue;
      // CONTRADICTED wins: never resurrect a finding that the deterministic
      // phase already invalidated. Same for WEAK_EVIDENCE.
      if (
        finding.qualityStatus === "CONTRADICTED" ||
        finding.qualityStatus === "WEAK_EVIDENCE"
      ) {
        continue;
      }
      finding.qualityStatus = finding.qualityStatus ?? "REDACTED";
      finding.visibleInReport = true;
      touched += 1;
    }
    return { ruleId: "visibility.keep_redacted", phase: "visibility", findingsTouched: touched };
  },
};
