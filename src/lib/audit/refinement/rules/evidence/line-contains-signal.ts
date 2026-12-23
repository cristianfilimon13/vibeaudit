import type { QualityRule } from "../types";
import { readSmallFileCached } from "./file-cache";
const STOP_WORDS = new Set([
  "the",
  "and",
  "with",
  "that",
  "from",
  "into",
  "this",
  "have",
  "your",
  "audit",
  "finding",
  "report",
]);

export const lineContainsSignalRule: QualityRule = {
  id: "evidence.line_contains_signal",
  version: "1.0.0",
  phase: "evidence",
  async run(ctx) {
    let touched = 0;

    for (const finding of ctx.findings) {
      if (
        !finding.filePath ||
        !finding.lineNumber ||
        finding.qualityStatus === "CONTRADICTED"
      ) {
        continue;
      }

      // Null for a missing file or one outside the repository: skip.
      const content = await readSmallFileCached(ctx, finding.filePath);
      if (!content) continue;
      const lines = content.split("\n");
      const start = Math.max(0, finding.lineNumber - 4);
      const end = Math.min(lines.length, finding.lineNumber + 3);
      const window = lines.slice(start, end).join(" ").toLowerCase();
      const tokens = extractTokens(`${finding.title} ${finding.description}`);

      if (tokens.length > 0 && !tokens.some((token) => window.includes(token))) {
        finding.qualityStatus = "WEAK_EVIDENCE";
        finding.visibleInReport = false;
        finding.qualityReasons = [
          ...new Set([...finding.qualityReasons, "evidence.line_contains_signal"]),
        ];
        finding.sourceMetadata = {
          ...(finding.sourceMetadata ?? {}),
          evidenceChecks: appendEvidenceCheck(
            finding.sourceMetadata,
            "line_contains_signal_miss"
          ),
        };
        touched += 1;
      } else {
        finding.sourceMetadata = {
          ...(finding.sourceMetadata ?? {}),
          evidenceChecks: appendEvidenceCheck(
            finding.sourceMetadata,
            "line_contains_signal_hit"
          ),
        };
      }
    }

    return {
      ruleId: "evidence.line_contains_signal",
      phase: "evidence",
      findingsTouched: touched,
    };
  },
};

function extractTokens(value: string) {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 3 && !STOP_WORDS.has(token))
    .slice(0, 3);
}

function appendEvidenceCheck(sourceMetadata: Record<string, unknown> | null, check: string) {
  const existing = Array.isArray(sourceMetadata?.evidenceChecks)
    ? (sourceMetadata?.evidenceChecks as string[])
    : [];
  return [...existing, check];
}
