import type {
  AuditDomain,
  AuditRefinementStatus,
  FindingQualityStatus,
  FindingSeverity,
  FindingStatus,
  ReviewerVerdict,
} from "@/generated/prisma";
import type { ClaudeKeySource } from "@/lib/audit/anthropic-key";
import type { AuditEngine } from "@/lib/audit/backend";

export type RulePhase =
  | "format"
  | "evidence"
  | "reviewer"
  | "dedupe"
  | "visibility"
  | "scoring";

/**
 * How the reviewer's evidence snippet was obtained. `null` means the evidence
 * backfill rule hasn't run yet, or the finding already had a real
 * `codeSnippet` and was left untouched. The two `skip_*` values mean the
 * selector must never send this finding to the reviewer LLM at all — there is
 * nothing to verify a claim against, and mirroring the claim itself back as
 * "evidence" is the bug this type exists to prevent.
 */
export type ReviewerEvidenceSource =
  | "line_backfill"
  | "file_backfill"
  | "skip_no_evidence"
  | "skip_absence_claim"
  | null;

export interface RefinedFindingState {
  id: string;
  auditResultId: string;
  domain?: AuditDomain;
  status: FindingStatus;
  severity: FindingSeverity;
  reviewedSeverity: FindingSeverity | null;
  title: string;
  description: string;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  acceptedRiskId: string | null;
  sourceMetadata: Record<string, unknown> | null;
  qualityStatus: FindingQualityStatus | null;
  visibleInReport: boolean;
  qualityReasons: string[];
  redactionApplied: boolean;
  // From Finding.fingerprint, part of the reviewer cache key. An LLM finding's
  // fingerprint names its audit result, so a re-audit gives the finding a new one.
  fingerprint: string;
  duplicateGroupKey: string | null;
  duplicateOfId: string | null;
  reviewerVerdict: ReviewerVerdict | null;
  reviewerReason: string | null;
  reviewerCitation: string | null;
  // In-memory only — never persisted (persistence.ts writes explicit columns
  // and excludes these fields; Finding.codeSnippet stays untouched,
  // per the raw-immutability invariant).
  reviewerEvidence: string | null;
  reviewerEvidenceSourceLength?: number;
  reviewerEvidenceSource: ReviewerEvidenceSource;
}

export interface RefinedAuditResultState {
  /** The audit of the domain did not finish, so the domain has no grade. */
  domainFailed: boolean;
  auditResultId: string;
  domain?: AuditDomain;
  markdownRaw: string | null;
  markdownRefined: string | null;
  grade: string | null;
  gradeRefined: string | null;
  cleanupEffort: string | null;
  score: number | null;
  scoreRefined: number | null;
  refinedSeverityCounts: Record<string, unknown> | null;
}

export interface RefinementTelemetryState {
  status: AuditRefinementStatus;
  findingsInput: number;
  findingsVisible: number;
  findingsHidden: number;
  findingsRedacted: number;
  findingsContradicted: number;
  findingsWeakEvidence: number;
  findingsAbsenceClaim: number;
  findingsDuplicateCrossDomain: number;
  reviewerCallsCount: number;
  reviewerCallsFailed: number;
  reviewerCostUsd: string;
  summary: Record<string, unknown> | null;
}

export interface RuleContext {
  auditRunId: string;
  projectId: string;
  userId?: string;
  repoPath: string;
  repoHead?: string | null;
  branch?: string | null;
  engine?: AuditEngine;
  model?: string | null;
  /** Key source for API-path quality calls. "managed" burns platform credit; "byok" uses the user's key. */
  keySource: ClaudeKeySource;
  /** Decrypted BYOK key, present iff keySource === "byok". */
  apiKey?: string;
  scopeAuditResultId?: string;
  fileCache?: Map<string, string | null>;
  findings: RefinedFindingState[];
  results: RefinedAuditResultState[];
  telemetry: RefinementTelemetryState;
  // A progress tick, not a DB write. Called by long rules (the reviewer
  // batch loop) to signal forward progress; the engine's heartbeat reads the
  // accumulated tick count to advance lastProgressAt.
  heartbeat?: () => void;
  /** The run's cancel signal. Once it aborts, the pipeline stops and a cancel is not a rule failure. */
  signal?: AbortSignal;
}

export interface RuleOutcome {
  ruleId: string;
  phase: RulePhase;
  findingsTouched: number;
  diagnostics?: string[];
  metadata?: Record<string, unknown>;
}

export interface QualityRule {
  id: string;
  version: string;
  phase: RulePhase;
  run(ctx: RuleContext): Promise<RuleOutcome>;
}
