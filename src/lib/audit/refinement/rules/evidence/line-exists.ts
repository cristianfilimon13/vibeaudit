import type { QualityRule } from "../types";
import { readSmallFileCached } from "./file-cache";

export const lineExistsRule: QualityRule = {
  id: "evidence.line_exists",
  version: "1.0.0",
  phase: "evidence",
  async run(ctx) {
    let touched = 0;

    for (const finding of ctx.findings) {
      if (!finding.filePath || !finding.lineNumber || finding.qualityStatus === "CONTRADICTED") {
        continue;
      }

      // Null for a missing file or one outside the repository: skip.
      const content = await readSmallFileCached(ctx, finding.filePath);
      if (content == null) continue;
      const lineCount = content.split("\n").length;
      if (finding.lineNumber > lineCount) {
        touched += markContradicted(finding, "line_out_of_range");
      } else {
        finding.sourceMetadata = {
          ...(finding.sourceMetadata ?? {}),
          evidenceChecks: appendEvidenceCheck(finding.sourceMetadata, "line_exists"),
        };
      }
    }

    return { ruleId: "evidence.line_exists", phase: "evidence", findingsTouched: touched };
  },
};

function appendEvidenceCheck(sourceMetadata: Record<string, unknown> | null, check: string) {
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
