import type { RefinedFindingState } from "../rules/types";

/**
 * Reviewer call selection per spec (epic Architecture §Anti-hallucination):
 *   - skip CONTRADICTED (deterministic phase already eliminated them)
 *   - skip REDACTED (orthogonal — redaction doesn't invalidate the claim)
 *   - skip DUPLICATE / HIDDEN_FROM_REPORT (already excluded from report)
 *   - skip findings already marked as duplicates (duplicateOfId)
 *   - skip findings the evidence-backfill rule couldn't back with real evidence
 *     (reviewerEvidenceSource "skip_no_evidence") or that are absence claims
 *     (reviewerEvidenceSource "skip_absence_claim") — Option A+:
 *     sending these to the LLM means verifying a claim against itself
 *   - always include WEAK_EVIDENCE (LLM may confirm or contradict)
 *   - otherwise include HIGH / CRITICAL severity (high-stakes claims worth the cost)
 *   - skip verified LOW/MEDIUM (already structurally confirmed; cost not justified)
 */
export function selectFindingsForReviewer(findings: RefinedFindingState[]) {
  return findings.filter((finding) => {
    if (finding.duplicateOfId) return false;
    if (
      finding.qualityStatus === "CONTRADICTED" ||
      finding.qualityStatus === "REDACTED" ||
      finding.qualityStatus === "DUPLICATE" ||
      finding.qualityStatus === "HIDDEN_FROM_REPORT"
    ) {
      return false;
    }
    if (
      finding.reviewerEvidenceSource === "skip_no_evidence" ||
      finding.reviewerEvidenceSource === "skip_absence_claim"
    ) {
      return false;
    }
    if (finding.qualityStatus === "WEAK_EVIDENCE") return true;
    return finding.severity === "HIGH" || finding.severity === "CRITICAL";
  });
}
