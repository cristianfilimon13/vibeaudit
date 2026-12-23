import type { FindingSource, FindingStatus } from "@/generated/prisma";
import type { DomainGrade, SeverityCount, SeverityLevel } from "@/lib/findings/grade";
import type { MarkOrigin } from "@/lib/findings/mark-origin";
import type { DomainMatchErrorCode } from "./types";

export type DomainMatchState = "NONE" | "PENDING" | "COMPLETED" | "FAILED";

export interface DomainHistoryEntry {
  resultId: string;
  createdAt: string;
  supersededAt: string | null;
  grade: DomainGrade | null;
  score: number | null;
  visibleFindingCount: number;
  matchState: DomainMatchState | null;
  certified: boolean;
}

export interface DomainHistoryResponse {
  live: DomainHistoryEntry;
  history: DomainHistoryEntry[];
  /** The page breadcrumb names the run the way the domain page does. */
  run: { runNumber: number | null; projectName: string };
}

/**
 * How a single-domain re-audit relates one live finding to the results it
 * replaced. `since` is the creation date of the oldest result that had the
 * finding; `orEarlier` says the chain could not be read further back.
 */
export type DomainFindingLabel =
  | { kind: "NEW" }
  | { kind: "STILL_THERE"; since: string; orEarlier: boolean };

export interface DomainFindingLabelsResponse {
  /** Keyed by live finding id. Empty when no stored match can tell New from Still there. */
  labels: Record<string, DomainFindingLabel>;
}

export interface DomainCompareFinding {
  id: string;
  title: string;
  description: string;
  severity: SeverityLevel;
  auditorSeverity: SeverityLevel | null;
  status: FindingStatus;
  source: FindingSource;
  category: string | null;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  acceptedRiskId: string | null;
  acceptedRisk: { arId: string; title: string } | null;
  markMovedFrom: MarkOrigin | null;
  createdAt: string;
}

export interface DomainCompareSide {
  resultId: string;
  createdAt: string;
  supersededAt: string | null;
  grade: DomainGrade | null;
  score: number | null;
  counts: SeverityCount;
  certified: boolean;
}

export interface DomainCompareStillThere {
  newer: DomainCompareFinding;
  older: DomainCompareFinding[];
  severityChange: { from: SeverityLevel; to: SeverityLevel } | null;
  cameBack: boolean;
}

export interface DomainCompareResponse {
  live: DomainCompareSide;
  older: DomainCompareSide;
  delta: { score: number | null };
  match: {
    status: DomainMatchState;
    trigger: "REAUDIT" | "ON_DEMAND" | null;
    errorCode: DomainMatchErrorCode | null;
    matchedAt: string | null;
    marksMovedAt: string | null;
    inProgress: boolean;
    reauditRunning: boolean;
    stale: boolean;
    retryable: boolean;
  };
  blocked: null | "NOT_GRADED" | "NOT_CERTIFIED";
  groups: {
    fixed: DomainCompareFinding[];
    stillThere: DomainCompareStillThere[];
    new: DomainCompareFinding[];
  } | null;
  sideBySide: { older: DomainCompareFinding[]; newer: DomainCompareFinding[] } | null;
}
