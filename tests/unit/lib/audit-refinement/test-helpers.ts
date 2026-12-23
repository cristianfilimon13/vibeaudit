import type {
  RefinedAuditResultState,
  RefinedFindingState,
  RuleContext,
} from "@/lib/audit/refinement";

export function buildFinding(
  overrides: Partial<RefinedFindingState> = {}
): RefinedFindingState {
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
    fingerprint: `fp-${overrides.id ?? "finding-1"}`,
    duplicateGroupKey: null,
    duplicateOfId: null,
    reviewerVerdict: null,
    reviewerReason: null,
    reviewerCitation: null,
    reviewerEvidence: null,
    reviewerEvidenceSource: null,
    ...overrides,
  };
}

export function buildResult(
  overrides: Partial<RefinedAuditResultState> = {}
): RefinedAuditResultState {
  return {
    auditResultId: "result-1",
    domainFailed: false,
    domain: "SECURITY",
    markdownRaw: "---",
    markdownRefined: null,
    grade: "B",
    gradeRefined: null,
    cleanupEffort: null,
    score: 80,
    scoreRefined: null,
    refinedSeverityCounts: null,
    ...overrides,
  };
}

export function buildContext(overrides: Partial<RuleContext> = {}): RuleContext {
  return {
    auditRunId: "run-1",
    projectId: "project-1",
    repoPath: "/tmp/repo",
    keySource: "managed",
    repoHead: "abc123",
    branch: "main",
    fileCache: new Map(),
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
    ...overrides,
  };
}
