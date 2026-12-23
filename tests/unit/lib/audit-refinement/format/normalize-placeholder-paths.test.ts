import { describe, expect, it } from "vitest";

import { normalizePlaceholderPathsRule } from "@/lib/audit/refinement/rules/format/normalize-placeholder-paths";
import type { RuleContext } from "@/lib/audit/refinement";

function buildContext(filePath: string): RuleContext {
  return {
    auditRunId: "run-1",
    repoPath: "/tmp/repo",
    keySource: "managed",
    findings: [
      {
        id: "finding-1",
        auditResultId: "result-1",
        domain: "SECURITY",
        severity: "HIGH",
        reviewedSeverity: null,
        title: "Example finding",
        description: "Example description",
        filePath,
        lineNumber: 10,
        codeSnippet: null,
        suggestion: null,
        acceptedRiskId: null,
        sourceMetadata: null,
        qualityStatus: null,
        visibleInReport: true,
        qualityReasons: [],
        redactionApplied: false,
        fingerprint: null,
        duplicateGroupKey: null,
        duplicateOfId: null,
        reviewerVerdict: null,
        reviewerReason: null,
        reviewerCitation: null,
      },
    ],
    results: [],
    telemetry: {
      status: "PENDING",
      findingsInput: 1,
      findingsVisible: 1,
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

describe("normalizePlaceholderPathsRule", () => {
  it("normalizes descriptive placeholder paths", async () => {
    const ctx = buildContext("Multiple files");

    await normalizePlaceholderPathsRule.run(ctx);

    expect(ctx.findings[0]?.filePath).toBeNull();
    expect(ctx.findings[0]?.sourceMetadata).toEqual({
      rawPathClaim: "Multiple files",
    });
  });

  it("leaves real paths untouched", async () => {
    const ctx = buildContext("src/app/page.tsx");

    await normalizePlaceholderPathsRule.run(ctx);

    expect(ctx.findings[0]?.filePath).toBe("src/app/page.tsx");
    expect(ctx.findings[0]?.sourceMetadata).toBeNull();
  });
});
