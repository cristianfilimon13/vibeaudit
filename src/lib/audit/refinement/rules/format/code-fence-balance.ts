import type { QualityRule } from "../types";

const CODE_FENCE_PATTERN = /^```/gm;

export const codeFenceBalanceRule: QualityRule = {
  id: "format.code_fence_balance",
  version: "1.0.0",
  phase: "format",
  async run(ctx) {
    let touched = 0;

    for (const result of ctx.results) {
      const markdown = result.markdownRefined ?? result.markdownRaw;
      if (!markdown) continue;

      const count = markdown.match(CODE_FENCE_PATTERN)?.length ?? 0;
      if (count % 2 === 0) continue;

      result.markdownRefined = `${markdown.trimEnd()}\n\`\`\`\n`;
      touched += 1;
    }

    return {
      ruleId: "format.code_fence_balance",
      phase: "format",
      findingsTouched: touched,
    };
  },
};
