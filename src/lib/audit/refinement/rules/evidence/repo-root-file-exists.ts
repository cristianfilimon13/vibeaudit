import { resolveContainedPath } from "@/lib/audit/tools/contained-path";

import type { QualityRule } from "../types";

const ROOT_FILES = ["README.md", "LICENSE", "package.json"];

export const repoRootFileExistsRule: QualityRule = {
  id: "evidence.repo_root_file_exists",
  version: "1.1.0",
  phase: "evidence",
  async run(ctx) {
    let touched = 0;
    for (const finding of ctx.findings) {
      const haystack = `${finding.title} ${finding.description}`.toLowerCase();
      const rootFile = ROOT_FILES.find((file) => haystack.includes(file.toLowerCase()));
      if (!rootFile || finding.filePath) continue;

      // Only act on absence claims (set by absence_claim_detect earlier in phase).
      // If the finding doesn't claim the file is missing, presence proves nothing.
      const pathStatus = finding.sourceMetadata?.pathStatus;
      if (pathStatus !== "absence_claim") continue;

      const resolved = await resolveContainedPath(ctx.repoPath, rootFile);
      if (resolved.ok) {
        // Claim was "file missing" but it exists → deterministic contradiction.
        finding.qualityStatus = "CONTRADICTED";
        finding.visibleInReport = false;
        finding.qualityReasons = [
          ...new Set([...finding.qualityReasons, "evidence.repo_root_file_exists"]),
        ];
        finding.sourceMetadata = {
          ...(finding.sourceMetadata ?? {}),
          evidenceChecks: appendEvidenceCheck(
            finding.sourceMetadata,
            `root_file_present:${rootFile}`
          ),
        };
        touched += 1;
      } else {
        // File really is missing, or it is a symlink out of the repository —
        // claim consistent with reality. Note the check but don't override
        // status (some other rule may have an opinion).
        finding.sourceMetadata = {
          ...(finding.sourceMetadata ?? {}),
          evidenceChecks: appendEvidenceCheck(
            finding.sourceMetadata,
            `root_file_missing:${rootFile}`
          ),
        };
      }
    }
    return {
      ruleId: "evidence.repo_root_file_exists",
      phase: "evidence",
      findingsTouched: touched,
    };
  },
};

function appendEvidenceCheck(sourceMetadata: Record<string, unknown> | null, check: string) {
  const existing = Array.isArray(sourceMetadata?.evidenceChecks)
    ? (sourceMetadata?.evidenceChecks as string[])
    : [];
  return [...existing, check];
}
