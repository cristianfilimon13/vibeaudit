import type { QualityRule } from "../types";

// Patterns that indicate the LLM emitted a non-file path (a description like
// "Multiple components" instead of a real path). Anything containing whitespace
// is treated as a placeholder by default, since real filesystem paths don't
// contain spaces in this codebase.
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^multiple\b/i,
  /\bmultiple files\b/i,
  /^\[.+\]$/,
  /^\w+-level\b/i,
  /^project\s+root$/i,
  /^repo(sitory)?\s+root$/i,
  /^various\b/i,
  /\s/,
];

export const normalizePlaceholderPathsRule: QualityRule = {
  id: "format.normalize_placeholder_paths",
  version: "1.1.0",
  phase: "format",
  async run(ctx) {
    let touched = 0;

    for (const finding of ctx.findings) {
      if (!finding.filePath) continue;

      const normalized = finding.filePath.trim();
      if (!normalized) continue;
      if (!PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(normalized))) continue;

      finding.sourceMetadata = {
        ...(finding.sourceMetadata ?? {}),
        rawPathClaim: finding.filePath,
      };
      finding.filePath = null;
      finding.qualityReasons = [
        ...new Set([...finding.qualityReasons, "format.normalize_placeholder_paths"]),
      ];
      touched += 1;
    }

    return {
      ruleId: "format.normalize_placeholder_paths",
      phase: "format",
      findingsTouched: touched,
    };
  },
};
