import type { QualityRule } from "../types";

const INLINE_SCORE_PATTERNS = [
  /^##\s*Score:\s*\d+\s*$/gim,
  /^Score:\s*\d+(?:\.\d+)?\s*\/\s*10\s*$/gim,
];

export const removeInlineScoreConflictsRule: QualityRule = {
  id: "format.remove_inline_score_conflicts",
  version: "1.0.0",
  phase: "format",
  async run(ctx) {
    let touched = 0;

    for (const result of ctx.results) {
      const markdown = result.markdownRefined ?? result.markdownRaw;
      if (!markdown) continue;

      const cleaned = INLINE_SCORE_PATTERNS.reduce(
        (value, pattern) => value.replace(pattern, ""),
        markdown
      )
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      if (cleaned !== markdown) {
        result.markdownRefined = `${cleaned}\n`;
        touched += 1;
      }
    }

    return {
      ruleId: "format.remove_inline_score_conflicts",
      phase: "format",
      findingsTouched: touched,
    };
  },
};
