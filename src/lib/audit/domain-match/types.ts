import type { FindingSeverity } from "@/generated/prisma";
import type { AuditEngine } from "@/lib/audit/engine-helpers";
import type { KeySource } from "@/lib/audit/backend";
import type { PublicFailureText } from "@/lib/audit/failure-text";

export const DOMAIN_MATCH_ERROR_CODES = [
  "TIMEOUT",
  "BUDGET",
  "TOO_LARGE",
  "INVALID_RESPONSE",
  "ENGINE",
  "INPUTS_CHANGED",
] as const;

export type DomainMatchErrorCode = (typeof DOMAIN_MATCH_ERROR_CODES)[number];

export type MatchFailure = { errorCode: DomainMatchErrorCode; errorMessage: PublicFailureText };

export type DomainMatchPair = {
  olderFindingId: string;
  newerFindingId: string;
  reason: string;
};

export type DomainMatchInputFinding = {
  id: string;
  title: string;
  severity: FindingSeverity;
  category: string | null;
  location: string | null;
  description: string;
};

export type DomainMatchAliases = {
  older: Record<string, string>;
  newer: Record<string, string>;
};

export type RunDomainMatchParams = {
  auditRunId: string;
  newerResultId: string;
  olderResultId: string;
  trigger: "REAUDIT" | "ON_DEMAND";
  engine?: AuditEngine | null;
  engineModel?: string | null;
  keySource?: KeySource;
  /** The run's cancellation signal. A cancel stops the match call and is thrown on, not recorded as a failure. */
  signal?: AbortSignal;
};

export type DomainMatchOutcome =
  | { status: "COMPLETED"; matchId: string; pairs: DomainMatchPair[]; marksMoved: number }
  | ({ status: "FAILED"; matchId: string } & MatchFailure)
  | { status: "SKIPPED"; reason: "NOT_GRADED" | "NOT_CERTIFIED" | "NOT_HISTORY" };
