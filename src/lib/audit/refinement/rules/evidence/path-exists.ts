import { resolveContainedPath } from "@/lib/audit/tools/contained-path";

import type { QualityRule } from "../types";

export const pathExistsRule: QualityRule = {
  id: "evidence.path_exists",
  version: "1.0.0",
  phase: "evidence",
  async run(ctx) {
    let touched = 0;

    for (const finding of ctx.findings) {
      const pathStatus =
        typeof finding.sourceMetadata?.pathStatus === "string"
          ? finding.sourceMetadata.pathStatus
          : null;
      // An omitted credential-bearing path cannot be checked on disk.
      if (pathStatus === "absence_claim" || finding.sourceMetadata?.pathRedacted === true) continue;
      if (!finding.filePath) {
        touched += markContradicted(finding, "missing_path");
        continue;
      }

      // A path outside the repository counts as a missing file.
      const resolved = await resolveContainedPath(ctx.repoPath, finding.filePath);
      if (resolved.ok) {
        finding.sourceMetadata = {
          ...(finding.sourceMetadata ?? {}),
          evidenceChecks: appendEvidenceCheck(finding.sourceMetadata, "path_exists"),
        };
      } else {
        touched += markContradicted(finding, "missing_file");
      }
    }

    return { ruleId: "evidence.path_exists", phase: "evidence", findingsTouched: touched };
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

function markContradicted(
  finding: {
    qualityStatus: string | null;
    visibleInReport: boolean;
    qualityReasons: string[];
    sourceMetadata: Record<string, unknown> | null;
  },
  reason: string
) {
  finding.qualityStatus = "CONTRADICTED";
  finding.visibleInReport = false;
  finding.qualityReasons = [...new Set([...finding.qualityReasons, `evidence.${reason}`])];
  finding.sourceMetadata = {
    ...(finding.sourceMetadata ?? {}),
    evidenceChecks: appendEvidenceCheck(finding.sourceMetadata, reason),
  };
  return 1;
}
