import { describe, expect, it } from "vitest";

import { codeFenceBalanceRule } from "@/lib/audit/refinement/rules/format/code-fence-balance";
import type { RuleContext } from "@/lib/audit/refinement";

function buildContext(markdownRaw: string): RuleContext {
  return {
    auditRunId: "run-1",
    repoPath: "/tmp/repo",
    keySource: "managed",
    findings: [],
    results: [
      {
        auditResultId: "result-1",
        domain: "SECURITY",
        markdownRaw,
        markdownRefined: null,
        grade: "B",
        gradeRefined: null,
        score: 80,
        scoreRefined: null,
        refinedSeverityCounts: null,
      },
    ],
    telemetry: {
      status: "PENDING",
      findingsInput: 0,
      findingsVisible: 0,
      findingsHidden: 0,
      findingsRedacted: 0,
      findingsContradicted: 0,
      findingsWeakEvidence: 0,
      findingsAbsenceClaim: 0,
      findingsDuplicateCrossDomain: 0,
      reviewerCallsCount: 0,
      reviewerCallsFailed: 0,
      reviewerCostUsd: "0",
      summary: null,
    },
  };
}

describe("codeFenceBalanceRule", () => {
  it("closes an unbalanced code fence", async () => {
    const ctx = buildContext("```ts\nconst a = 1;");

    await codeFenceBalanceRule.run(ctx);

    expect(ctx.results[0]?.markdownRefined).toBe("```ts\nconst a = 1;\n```\n");
  });

  it("leaves balanced fences untouched", async () => {
    const markdown = "```ts\nconst a = 1;\n```";
    const ctx = buildContext(markdown);

    await codeFenceBalanceRule.run(ctx);

    expect(ctx.results[0]?.markdownRefined).toBeNull();
  });
});
