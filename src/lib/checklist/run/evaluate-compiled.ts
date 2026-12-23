/**
 * The verdict of one COMPILED check from its inventory and violation matches.
 * Pure: no IO, no clock.
 *
 *   - examined = distinct inventory elements; failed = distinct elements that
 *     hold a violation (a violation outside every inventory match counts as its
 *     own element: a failure is never dropped);
 *   - ≥1 failed element → FAIL (a known failure stands even when some other
 *     file of the check was skipped);
 *   - a file of the check's elements skipped or unreadable by the scan →
 *     CANNOT_EVALUATE / FILE_SKIPPED | PARSE_ERROR | TIMEOUT (a check never
 *     passes on code it did not see);
 *   - 0 elements → CANNOT_EVALUATE / ZERO_ELEMENTS;
 *   - otherwise PASS.
 * `elementsExpected` is the independent count (`countElementSource`);
 * `coverageFlag` = examined < 50 % of it.
 */
import type { CheckCannotEvaluateReason } from "@/generated/prisma";

import { computeElementKey } from "../element-key";

export const COVERAGE_RATIO = 0.5;

/** Why the scan did not fully read a file. */
export type FileIssue = "over_max_bytes" | "not_scanned" | "PARSE_ERROR" | "TIMEOUT";

/** One Opengrep match, resolved against the file: key, first line, snippet. */
export type ResolvedMatch = {
  path: string;
  startLine: number;
  endLine: number;
  /** `computeElementKey` of this match (symbol, else first line). */
  elementKey: string;
  /** The matched lines (unredacted client code — redact before any write). */
  snippet: string;
};

export type ElementVerdict = {
  elementKey: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
  verdict: "PASS" | "FAIL" | "CANNOT_EVALUATE";
};

export type CompiledEvaluation = {
  status: "PASS" | "FAIL" | "CANNOT_EVALUATE";
  reason: CheckCannotEvaluateReason | null;
  elementsExamined: number;
  elementsFailed: number;
  elementsExpected: number | null;
  coverageFlag: boolean;
  /** Failed elements first, then passing ones, then affected files; each group by elementKey. */
  elements: ElementVerdict[];
};

export type CompiledEvaluationInput = {
  inventory: ResolvedMatch[];
  violations: ResolvedMatch[];
  /** The independent element count; null when the source cannot count (no graph). */
  expected: { count: number; files: string[] } | null;
  fileIssues: ReadonlyMap<string, FileIssue>;
};

export function evaluateCompiled(input: CompiledEvaluationInput): CompiledEvaluation {
  // A file the scan did not read gives no PASS and no FAIL: it is reported as affected.
  const read = (match: ResolvedMatch) => !isUnreadIssue(input.fileIssues.get(match.path));
  const elements = new Map<string, ResolvedMatch>();
  for (const match of input.inventory.filter(read).sort(compareMatch)) {
    if (!elements.has(match.elementKey)) elements.set(match.elementKey, match);
  }

  const failed = new Map<string, ElementVerdict>();
  for (const violation of input.violations.filter(read).sort(compareMatch)) {
    const owner = containingElement(input.inventory, violation);
    const key = owner?.elementKey ?? violation.elementKey;
    if (failed.has(key)) continue;
    failed.set(key, {
      elementKey: key,
      filePath: owner?.path ?? violation.path,
      lineNumber: violation.startLine,
      snippet: violation.snippet,
      verdict: "FAIL",
    });
  }

  const passed: ElementVerdict[] = [...elements.values()]
    .filter((element) => !failed.has(element.elementKey))
    .map((element) => ({
      elementKey: element.elementKey,
      filePath: element.path,
      lineNumber: element.startLine,
      snippet: element.snippet,
      verdict: "PASS" as const,
    }));

  // A violation in a file the scan did not read is evidence too: its file is affected.
  const elementFiles = new Set<string>([
    ...(input.expected?.files ?? []),
    ...input.inventory.map((match) => match.path),
    ...input.violations.filter((match) => !read(match)).map((match) => match.path),
  ]);
  const affected = [...elementFiles]
    .filter((file) => input.fileIssues.has(file))
    .sort(compareText)
    .map((file) => ({ file, issue: input.fileIssues.get(file)! }));

  const examined = new Set([...elements.keys(), ...failed.keys()]).size;
  const expected = input.expected?.count ?? null;
  const coverageFlag = expected !== null && expected > 0 && examined < COVERAGE_RATIO * expected;

  let status: CompiledEvaluation["status"];
  let reason: CheckCannotEvaluateReason | null = null;
  if (failed.size > 0) {
    status = "FAIL";
  } else if (affected.length > 0) {
    status = "CANNOT_EVALUATE";
    reason = issueReason(affected.map((entry) => entry.issue));
  } else if (examined === 0) {
    status = "CANNOT_EVALUATE";
    reason = "ZERO_ELEMENTS";
  } else {
    status = "PASS";
  }

  const affectedVerdicts: ElementVerdict[] = affected.map(({ file }) => ({
    // A file the scan never read has no element anchor: the file is the element.
    elementKey: computeElementKey({ filePath: file, symbol: null, firstLine: "" }),
    filePath: file,
    lineNumber: 0,
    snippet: "",
    verdict: "CANNOT_EVALUATE",
  }));

  return {
    status,
    reason,
    elementsExamined: examined,
    elementsFailed: failed.size,
    elementsExpected: expected,
    coverageFlag,
    elements: [
      ...[...failed.values()].sort(compareKey),
      ...passed.sort(compareKey),
      ...affectedVerdicts,
    ],
  };
}

/** FILE_SKIPPED wins (the file was not read at all), then PARSE_ERROR, then TIMEOUT. */
function issueReason(issues: FileIssue[]): CheckCannotEvaluateReason {
  if (issues.some(isUnreadIssue)) return "FILE_SKIPPED";
  if (issues.includes("PARSE_ERROR")) return "PARSE_ERROR";
  return "TIMEOUT";
}

/** The file was not read at all (too big, not scanned, or outside the repo). */
export function isUnreadIssue(issue: FileIssue | undefined): boolean {
  return issue === "over_max_bytes" || issue === "not_scanned";
}

/** The smallest inventory match that holds the whole violation (validator rule). */
function containingElement(inventory: ResolvedMatch[], match: ResolvedMatch): ResolvedMatch | undefined {
  return inventory
    .filter((el) => el.path === match.path && el.startLine <= match.startLine && match.endLine <= el.endLine)
    .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine) || compareMatch(a, b))[0];
}

function compareMatch(a: ResolvedMatch, b: ResolvedMatch): number {
  return compareText(a.path, b.path) || a.startLine - b.startLine || a.endLine - b.endLine || compareText(a.elementKey, b.elementKey);
}

function compareKey(a: { elementKey: string }, b: { elementKey: string }): number {
  return compareText(a.elementKey, b.elementKey);
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
