import { describe, expect, it } from "vitest";

import { removeInlineScoreConflictsRule } from "@/lib/audit/refinement/rules/format/remove-inline-score-conflicts";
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

describe("removeInlineScoreConflictsRule", () => {
  it("removes inline score lines", async () => {
    const ctx = buildContext(`# Security Audit Report

## Score: 82

Score: 8.2 / 10

Paragraph`);

    await removeInlineScoreConflictsRule.run(ctx);

    expect(ctx.results[0]?.markdownRefined).toBe(`# Security Audit Report

Paragraph
`);
  });

  it("keeps reports without inline score conflicts untouched", async () => {
    const ctx = buildContext(`# Security Audit Report

Paragraph`);

    await removeInlineScoreConflictsRule.run(ctx);

    expect(ctx.results[0]?.markdownRefined).toBeNull();
  });
});
