/**
 * The shapes of the checklist's Json columns and the string-typed
 * columns that carry a closed set of values.
 *
 * This is the ONLY place these types live. The schema (prisma/schema.prisma)
 * stores them as `Json` / `String`; every writer builds them from here and every
 * reader narrows to them from here. Later code binds to these exact names and
 * shapes — never reshape one in place.
 */
import type { CheckClass, FindingSeverity } from "@/generated/prisma";

// ---------------------------------------------------------------------------
// ChecklistItem (compile)
// ---------------------------------------------------------------------------

/** `ChecklistItem.compileFlags` values: why a check is weaker than it looks. */
export const COMPILE_FLAGS = [
  "ZERO_ELEMENTS",
  "MUTANT_NOT_DETECTED",
  "LOW_COVERAGE",
  "LITERAL_IN_PATTERN",
  "NO_SOURCE",
  "RULE_PAIR_MISMATCH",
  "ELEMENT_CAP",
  "DOWNGRADED",
  "BUDGET",
] as const;

export type CompileFlag = (typeof COMPILE_FLAGS)[number];

/**
 * `ChecklistItem.elementSource`: the independent element count,
 * taken from a glob or from the code graph, never from the rule under test.
 */
export type ElementSource =
  | { kind: "glob"; pattern: string; countAtCompile: number }
  | { kind: "graph"; symbolKind: string; pathGlob: string; countAtCompile: number }
  | { kind: "none"; countAtCompile: 0 };

/**
 * One entry of `ChecklistItem.testCases`. A mutant applies `patch` to a copy of
 * `file` and must make the check fire; a clean case (`patch: null`) must stay
 * silent.
 */
export type TestCase = {
  kind: "mutant" | "clean";
  file: string;
  patch: { find: string; replace: string } | null;
  elementKey?: string;
  expect: "fire" | "silent";
  status: "validated" | "noisy" | "missing";
};

export type TrialFailure = {
  elementKey: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
};

/** `ChecklistItem.trialResult`: the check run once on the project at compile time. */
export type TrialResult = {
  status: "PASS" | "FAIL" | "CANNOT_EVALUATE";
  elementsExamined: number;
  elementsExpected: number | null;
  failures: TrialFailure[];
  mutantDetected: boolean | null;
};

// ---------------------------------------------------------------------------
// ChecklistVersion
// ---------------------------------------------------------------------------

/** `ChecklistVersion.trigger` values: why this version was proposed. */
export const CHECKLIST_TRIGGERS = [
  "initial",
  "zero_elements",
  "growth",
  "catalog_upgrade",
  "false_positive",
  "manual",
] as const;

export type ChecklistTrigger = (typeof CHECKLIST_TRIGGERS)[number];

/** `ChecklistVersion.codeRefKind` / `ChecklistRun.codeRefKind` values. */
export const CODE_REF_KINDS = ["git_sha", "content_hash"] as const;

export type CodeRefKind = (typeof CODE_REF_KINDS)[number];

/** `ChecklistVersion.compileSummary`. */
export type CompileSummary = {
  items: number;
  compiled: number;
  partial: number;
  judged: number;
  failed: number;
  flagsByKind: Partial<Record<CompileFlag, number>>;
  attemptsTotal: number;
  filesProfiled: number;
  budgetHit: boolean;
  profileHash: string;
  selectorVersion: string;
  costUsd: number;
};

// ---------------------------------------------------------------------------
// Judgement (JudgedAnswer.answer)
// ---------------------------------------------------------------------------

/** Something the judge saw outside the question; stored as ChecklistObservation. */
export type JudgeObservation = {
  title: string;
  description: string;
  filePath?: string;
  lineNumber?: number;
  severityHint?: FindingSeverity;
};

/** `JudgedAnswer.answer`. Passed through `redactSecrets` before the write. */
export type JudgeAnswer = {
  verdict: "PASS" | "FAIL" | "CANNOT_EVALUATE";
  reason: string;
  citation: string;
  observations: JudgeObservation[];
};

// ---------------------------------------------------------------------------
// Run (ChecklistRun, CheckResult, mirrored Finding)
// ---------------------------------------------------------------------------

/** One entry of `CheckResult.evidence` (≤50 per result, snippet ≤8k, redacted). */
export type CheckEvidenceEntry = {
  elementKey: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
  verdict: "PASS" | "FAIL" | "CANNOT_EVALUATE";
  exempt: boolean;
  acceptedRiskId?: string;
  exemptionExpired?: boolean;
  judgeReason?: string;
  judgeCitation?: string;
  reconfirm?: boolean;
};

/** Per-status check counts (`ChecklistRun.counts`, per domain and in total). */
export type ChecklistCounts = {
  pass: number;
  fail: number;
  notApplicable: number;
  cannotEvaluate: number;
  skipped: number;
};

/** `ChecklistRun.scanManifest`: what the scan was expected to see and what it saw. */
export type ScanManifest = {
  selectorVersion: string;
  filesExpected: number;
  filesScanned: number;
  skipped: Array<{ path: string; reason: "over_max_bytes" | "not_scanned" }>;
  errors: Array<{ path: string | null; ruleId: string | null; type: string }>;
};

/** `Finding.sourceMetadata` on a `source = CHECKLIST` finding. */
export type ChecklistFindingMetadata = {
  checkKey: string;
  itemId: string;
  elementKey: string;
  class: CheckClass;
  standardRefs: string[];
  carriedFromCannotEvaluate?: boolean;
};
