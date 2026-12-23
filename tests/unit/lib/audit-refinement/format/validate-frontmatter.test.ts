import { describe, expect, it } from "vitest";

import { validateFrontmatterRule } from "@/lib/audit/refinement/rules/format/validate-frontmatter";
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

describe("validateFrontmatterRule", () => {
  it("adds frontmatter when grade appears outside the header", async () => {
    const ctx = buildContext(`grade: B\n\n# Security Audit Report`);

    await validateFrontmatterRule.run(ctx);

    expect(ctx.results[0]?.markdownRefined).toBe(`---
grade: B
---

# Security Audit Report`);
  });

  it("skips markdown that already has frontmatter", async () => {
    const markdown = `---
grade: A
---

# Security Audit Report`;
    const ctx = buildContext(markdown);

    await validateFrontmatterRule.run(ctx);

    expect(ctx.results[0]?.markdownRefined).toBeNull();
  });
});
