import type { QualityRule } from "../types";

const ABSENCE_MARKERS = [
  "no ",
  "missing ",
  "not configured",
  "not found",
  "replaced by",
  "does not exist",
  "gap",
];

export const absenceClaimDetectRule: QualityRule = {
  id: "evidence.absence_claim_detect",
  version: "1.0.0",
  phase: "evidence",
  async run(ctx) {
    let touched = 0;
    for (const finding of ctx.findings) {
      const haystack = `${finding.title} ${finding.description}`.toLowerCase();
      if (!ABSENCE_MARKERS.some((marker) => haystack.includes(marker))) continue;
      finding.sourceMetadata = {
        ...(finding.sourceMetadata ?? {}),
        pathStatus: "absence_claim",
        evidenceChecks: appendEvidenceCheck(finding.sourceMetadata, "absence_claim"),
      };
      touched += 1;
      ctx.telemetry.findingsAbsenceClaim += 1;
    }
    return { ruleId: "evidence.absence_claim_detect", phase: "evidence", findingsTouched: touched };
  },
};

function appendEvidenceCheck(
  sourceMetadata: Record<string, unknown> | null,
  check: string
) {
  const existing = Array.isArray(sourceMetadata?.evidenceChecks)
    ? (sourceMetadata?.evidenceChecks as string[])
    : [];
  return [...existing, check];
}
