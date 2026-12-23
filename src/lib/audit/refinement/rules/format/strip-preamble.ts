import type { QualityRule } from "../types";

const PREAMBLE_MARKERS = [
  "now i have enough information",
  "looking at the codebase",
];

const REPORT_START_PATTERNS = [
  /^---\s*$/m,
  /^#\s+\S/m,
  /^#{3,4}\s*(C|H|M|L|I)-\d+\b/m,
];

export const stripPreambleRule: QualityRule = {
  id: "format.strip_preamble",
  version: "1.0.0",
  phase: "format",
  async run(ctx) {
    let touched = 0;

    for (const result of ctx.results) {
      const markdown = result.markdownRefined ?? result.markdownRaw;
      if (!markdown) continue;

      const normalized = markdown.toLowerCase();
      if (!PREAMBLE_MARKERS.some((marker) => normalized.includes(marker))) continue;

      const stripped = stripPreamble(markdown);
      if (stripped !== markdown) {
        result.markdownRefined = stripped;
        touched += 1;
      }
    }

    return {
      ruleId: "format.strip_preamble",
      phase: "format",
      findingsTouched: touched,
    };
  },
};

export function stripPreamble(markdown: string): string {
  const startIndexes = REPORT_START_PATTERNS.map((pattern) => markdown.search(pattern)).filter(
    (index) => index >= 0
  );
  if (startIndexes.length === 0) return markdown;

  const start = Math.min(...startIndexes);
  return start === 0 ? markdown : markdown.slice(start).trimStart();
}
