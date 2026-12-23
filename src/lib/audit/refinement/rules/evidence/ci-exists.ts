import { resolveContainedPath } from "@/lib/audit/tools/contained-path";

import type { QualityRule } from "../types";

const CI_PATHS = [".github/workflows", ".gitlab-ci.yml"];
// Word-boundary regex avoids substring false positives like "code" matching "ci"
// or "decision" matching "ci". Only whole CI/CD vocabulary triggers the check.
const CI_VOCAB_PATTERN = /\b(ci|cd|workflow|workflows|pipeline|pipelines|gitlab-?ci|github actions)\b/i;

export const ciExistsRule: QualityRule = {
  id: "evidence.ci_exists",
  version: "1.1.0",
  phase: "evidence",
  async run(ctx) {
    let touched = 0;
    for (const finding of ctx.findings) {
      const haystack = `${finding.title} ${finding.description}`;
      if (!CI_VOCAB_PATTERN.test(haystack)) continue;

      // Only act when the finding *claims* CI is absent — verified by the
      // absence_claim_detect rule (runs earlier in the evidence phase). Otherwise
      // the mention of CI is unrelated to absence and we have no signal.
      const pathStatus = finding.sourceMetadata?.pathStatus;
      if (pathStatus !== "absence_claim") continue;

      // A CI path that is a symlink out of the repository does not count.
      const checks = await Promise.all(
        CI_PATHS.map(
          async (ciPath) => (await resolveContainedPath(ctx.repoPath, ciPath)).ok
        )
      );

      if (checks.some(Boolean)) {
        // Claim was "CI missing" but CI exists → deterministic contradiction.
        finding.qualityStatus = "CONTRADICTED";
        finding.visibleInReport = false;
        finding.qualityReasons = [...new Set([...finding.qualityReasons, "evidence.ci_exists"])];
        finding.sourceMetadata = {
          ...(finding.sourceMetadata ?? {}),
          evidenceChecks: appendEvidenceCheck(finding.sourceMetadata, "ci_present"),
        };
        touched += 1;
      }
    }
    return { ruleId: "evidence.ci_exists", phase: "evidence", findingsTouched: touched };
  },
};

function appendEvidenceCheck(sourceMetadata: Record<string, unknown> | null, check: string) {
  const existing = Array.isArray(sourceMetadata?.evidenceChecks)
    ? (sourceMetadata?.evidenceChecks as string[])
    : [];
  return [...existing, check];
}
