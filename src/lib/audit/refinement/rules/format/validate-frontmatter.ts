import type { QualityRule } from "../types";

const FRONTMATTER_PATTERN = /^---\s*\ngrade:\s*([^\n]+)\n---\s*\n?/i;
const LOOSE_GRADE_PATTERN = /(?:^|\n)grade:\s*([^\n]+)\n/i;

export const validateFrontmatterRule: QualityRule = {
  id: "format.validate_frontmatter",
  version: "1.0.0",
  phase: "format",
  async run(ctx) {
    let touched = 0;

    for (const result of ctx.results) {
      const markdown = result.markdownRefined ?? result.markdownRaw;
      if (!markdown || FRONTMATTER_PATTERN.test(markdown)) continue;

      const match = markdown.match(LOOSE_GRADE_PATTERN);
      if (!match) continue;

      // Strip the loose grade line entirely (not replace with newline) to avoid
      // a stray blank gap where the line used to be.
      const stripped = markdown.replace(LOOSE_GRADE_PATTERN, "\n").replace(/\n{3,}/g, "\n\n");
      result.markdownRefined = `---\ngrade: ${match[1].trim()}\n---\n\n${stripped.trimStart()}`;
      touched += 1;
    }

    return {
      ruleId: "format.validate_frontmatter",
      phase: "format",
      findingsTouched: touched,
    };
  },
};
