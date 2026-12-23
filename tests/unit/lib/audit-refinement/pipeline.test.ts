import { describe, expect, it } from "vitest";

import { AuditCanceledError } from "@/lib/audit/cancellation";
import { runPipeline } from "@/lib/audit/refinement";
import type {
  QualityRule,
  RefinedAuditResultState,
  RefinedFindingState,
  RuleContext,
} from "@/lib/audit/refinement";

function buildFinding(): RefinedFindingState {
  return {
    id: "finding-1",
    auditResultId: "result-1",
    domain: "SECURITY",
    severity: "HIGH",
    reviewedSeverity: null,
    title: "Finding title",
    description: "Finding description",
    filePath: "src/app/api/foo.ts",
    lineNumber: 12,
    codeSnippet: "const leaked = true;",
    suggestion: null,
    acceptedRiskId: null,
    sourceMetadata: null,
    qualityStatus: null,
    status: "OPEN",
    visibleInReport: true,
    qualityReasons: [],
    redactionApplied: false,
    fingerprint: null,
    duplicateGroupKey: null,
    duplicateOfId: null,
    reviewerVerdict: null,
    reviewerReason: null,
    reviewerCitation: null,
  };
}

function buildResult(): RefinedAuditResultState {
  return {
    auditResultId: "result-1",
    domain: "SECURITY",
    markdownRaw: "---",
    markdownRefined: null,
    grade: "B",
    gradeRefined: null,
    score: 80,
    scoreRefined: null,
    refinedSeverityCounts: null,
  };
}

function buildContext(): RuleContext {
  return {
    auditRunId: "run-1",
    projectId: "project-1",
    repoPath: "/tmp/repo",
    keySource: "managed",
    repoHead: "abc123",
    branch: "main",
    findings: [buildFinding()],
    results: [buildResult()],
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

describe("runPipeline", () => {
  it("runs rules in the documented phase order", async () => {
    const phasesRun: string[] = [];
    const rules: QualityRule[] = [
      "scoring",
      "visibility",
      "format",
      "dedupe",
      "reviewer",
      "evidence",
    ].map((phase) => ({
      id: `${phase}.rule`,
      version: "1.0.0",
      phase: phase as QualityRule["phase"],
      async run() {
        phasesRun.push(phase);
        return {
          ruleId: `${phase}.rule`,
          phase: phase as QualityRule["phase"],
          findingsTouched: 0,
        };
      },
    }));

    const result = await runPipeline(rules, buildContext());

    expect(phasesRun).toEqual([
      "format",
      "evidence",
      "reviewer",
      "dedupe",
      "visibility",
      "scoring",
    ]);
    expect(result.outcomes).toHaveLength(6);
  });

  it("stops with AuditCanceledError, not PARTIAL_FAILED, when a rule throws on a canceled run", async () => {
    const controller = new AbortController();
    const ctx = { ...buildContext(), signal: controller.signal };
    const ran: string[] = [];
    const rules: QualityRule[] = [
      {
        id: "reviewer.rule",
        version: "1.0.0",
        phase: "reviewer",
        async run() {
          ran.push("reviewer");
          controller.abort();
          throw new Error("Request was aborted.");
        },
      },
      {
        id: "scoring.rule",
        version: "1.0.0",
        phase: "scoring",
        async run() {
          ran.push("scoring");
          return { ruleId: "scoring.rule", phase: "scoring", findingsTouched: 0 };
        },
      },
    ];

    await expect(runPipeline(rules, ctx)).rejects.toBeInstanceOf(AuditCanceledError);
    expect(ctx.telemetry.status).not.toBe("PARTIAL_FAILED");
    expect(ran).toEqual(["reviewer"]);
  });

  it("runs no rule once the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const ctx = { ...buildContext(), signal: controller.signal };
    const ran: string[] = [];
    const rules: QualityRule[] = [
      {
        id: "format.rule",
        version: "1.0.0",
        phase: "format",
        async run() {
          ran.push("format");
          return { ruleId: "format.rule", phase: "format", findingsTouched: 0 };
        },
      },
    ];

    await expect(runPipeline(rules, ctx)).rejects.toBeInstanceOf(AuditCanceledError);
    expect(ran).toEqual([]);
  });
});
