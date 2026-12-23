/**
 * The verdict of one PARTIAL or JUDGED check.
 *
 *   - PARTIAL: the elements are the inventory matches of the run's scan;
 *   - JUDGED: the elements are the `elementSource` files (one per file, anchored
 *     on the file's first line, judged around line 1).
 * Each element goes to the judge session (`buildJudgeElements` +
 * `judgeItem`). Aggregation:
 *   - ≥1 FAIL element → FAIL (a known failure stands);
 *   - a file of the elements skipped by the scan, or an element the judge could
 *     not answer → CANNOT_EVALUATE with that reason (never PASS on unseen code);
 *   - 0 elements → CANNOT_EVALUATE / ZERO_ELEMENTS;
 *   - otherwise PASS.
 * A judged FAIL is verified exactly when it took the double vote (CRITICAL /
 * HIGH), which the persist step derives from the item's severity.
 */
import type { CheckCannotEvaluateReason, FindingSeverity } from "@/generated/prisma";
import { buildJudgeElements } from "@/lib/checklist/judge/elements";
import type { JudgeElementVerdict, JudgeSession } from "@/lib/checklist/judge/judge";
import type { CheckEvidenceEntry, JudgeObservation } from "@/lib/checklist/types";
import type { ElementCount } from "@/lib/checklist/element-source";

import { computeElementKey } from "../element-key";
import { COVERAGE_RATIO, type FileIssue, type ResolvedMatch } from "./evaluate-compiled";
import type { RepoLines } from "./scan";

/** The outcome of one runnable item, before exemptions and redaction. */
export type ItemEvaluation = {
  status: "PASS" | "FAIL" | "CANNOT_EVALUATE";
  reason: CheckCannotEvaluateReason | null;
  elementsExamined: number;
  elementsFailed: number;
  elementsExpected: number | null;
  coverageFlag: boolean;
  /** Unredacted, `exempt: false`; exemptions and redaction come later. */
  entries: CheckEvidenceEntry[];
  observations: JudgeObservation[];
};

export type JudgedItem = {
  checkKey: string;
  class: "PARTIAL" | "JUDGED";
  severity: FindingSeverity;
  criterion: string;
  question: string | null;
  contentHash: string;
};

type ElementRef = { elementKey: string; filePath: string; lineNumber: number; snippet: string };

/** When several elements could not be answered, the most actionable reason wins. */
const JUDGE_REASON_PRIORITY: CheckCannotEvaluateReason[] = [
  "BUDGET_EXCEEDED",
  "JUDGE_ERROR",
  "JUDGE_UNPARSEABLE",
  "JUDGE_DISAGREEMENT",
  "FILE_SKIPPED",
  "PARSE_ERROR",
  "TIMEOUT",
];

export async function evaluateJudged(input: {
  item: JudgedItem;
  /** PARTIAL: the item's inventory matches. Ignored for JUDGED. */
  inventory: ResolvedMatch[];
  expected: ElementCount | null;
  fileIssues: ReadonlyMap<string, FileIssue>;
  repoPath: string;
  lines: RepoLines;
  session: JudgeSession;
}): Promise<ItemEvaluation> {
  const { item } = input;
  const refs = input.item.class === "PARTIAL"
    ? partialElements(input.inventory)
    : await judgedElements(input.expected, input.fileIssues, input.lines);

  // PARTIAL: the scan did not read a file of the elements. JUDGED: only files
  // too big to read — "not scanned" is meaningless for a check with no rule.
  const affected = affectedFiles(item.class, input, refs);
  const judgeable = refs.filter((ref) => !affected.has(ref.filePath));

  const elements = await buildJudgeElements({ repoPath: input.repoPath, elements: judgeable });
  const result = elements.length > 0
    ? await input.session.judgeItem({
        checkKey: item.checkKey,
        itemContentHash: item.contentHash,
        severity: item.severity,
        criterion: item.criterion,
        question: item.question ?? item.criterion,
        elements,
      })
    : { elements: [] as JudgeElementVerdict[], observations: [] as JudgeObservation[], elementCapHit: false };

  const byKey = new Map(judgeable.map((ref) => [ref.elementKey, ref]));
  const failed: CheckEvidenceEntry[] = [];
  const passed: CheckEvidenceEntry[] = [];
  const unanswered: CheckEvidenceEntry[] = [];
  const unansweredReasons: CheckCannotEvaluateReason[] = [];

  for (const verdict of result.elements) {
    const ref = byKey.get(verdict.elementKey);
    if (!ref) continue;
    const answer = verdict.answers[0];
    const entry: CheckEvidenceEntry = {
      elementKey: ref.elementKey,
      filePath: ref.filePath,
      lineNumber: ref.lineNumber,
      snippet: ref.snippet || answer?.citation || "",
      verdict: verdict.status,
      exempt: false,
      ...(answer?.reason ? { judgeReason: answer.reason } : verdict.reason ? { judgeReason: verdict.reason } : {}),
      ...(answer?.citation ? { judgeCitation: answer.citation } : {}),
    };
    if (verdict.status === "FAIL") {
      failed.push(entry);
    } else if (verdict.status === "PASS") {
      passed.push(entry);
    } else {
      unanswered.push(entry);
      if (verdict.reason) unansweredReasons.push(verdict.reason);
    }
  }

  const affectedEntries: CheckEvidenceEntry[] = [...affected.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([file, issue]) => {
      unansweredReasons.push(issueReason(issue));
      return {
        elementKey: computeElementKey({ filePath: file, symbol: null, firstLine: "" }),
        filePath: file,
        lineNumber: 0,
        snippet: "",
        verdict: "CANNOT_EVALUATE" as const,
        exempt: false,
      };
    });

  const examined = result.elements.length;
  const expected = input.expected?.count ?? null;
  const coverageFlag = expected !== null && expected > 0 && examined < COVERAGE_RATIO * expected;

  let status: ItemEvaluation["status"];
  let reason: CheckCannotEvaluateReason | null = null;
  if (failed.length > 0) {
    status = "FAIL";
  } else if (unansweredReasons.length > 0) {
    status = "CANNOT_EVALUATE";
    reason = JUDGE_REASON_PRIORITY.find((candidate) => unansweredReasons.includes(candidate)) ?? unansweredReasons[0];
  } else if (examined === 0) {
    status = "CANNOT_EVALUATE";
    reason = "ZERO_ELEMENTS";
  } else {
    status = "PASS";
  }

  return {
    status,
    reason,
    elementsExamined: examined,
    elementsFailed: failed.length,
    elementsExpected: expected,
    coverageFlag,
    entries: [...failed, ...passed, ...unanswered, ...affectedEntries],
    observations: result.observations,
  };
}

function partialElements(inventory: ResolvedMatch[]): ElementRef[] {
  const byKey = new Map<string, ElementRef>();
  const sorted = [...inventory].sort(
    (a, b) => compareText(a.path, b.path) || a.startLine - b.startLine || compareText(a.elementKey, b.elementKey)
  );
  for (const match of sorted) {
    if (byKey.has(match.elementKey)) continue;
    byKey.set(match.elementKey, {
      elementKey: match.elementKey,
      filePath: match.path,
      lineNumber: match.startLine,
      snippet: match.snippet,
    });
  }
  return [...byKey.values()];
}

async function judgedElements(
  expected: ElementCount | null,
  fileIssues: ReadonlyMap<string, FileIssue>,
  lines: RepoLines
): Promise<ElementRef[]> {
  const refs: ElementRef[] = [];
  for (const file of expected?.files ?? []) {
    // A file too big to read has no first line to anchor on: it is reported as affected.
    const firstLine = fileIssues.get(file) === "over_max_bytes" ? "" : await lines.firstLine(file);
    refs.push({
      elementKey: computeElementKey({ filePath: file, symbol: null, firstLine }),
      filePath: file,
      lineNumber: 1,
      snippet: "",
    });
  }
  return refs;
}

function affectedFiles(
  itemClass: JudgedItem["class"],
  input: { expected: ElementCount | null; fileIssues: ReadonlyMap<string, FileIssue> },
  refs: ElementRef[]
): Map<string, FileIssue> {
  const affected = new Map<string, FileIssue>();
  const files = new Set<string>([...(input.expected?.files ?? []), ...refs.map((ref) => ref.filePath)]);
  for (const file of files) {
    const issue = input.fileIssues.get(file);
    if (!issue) continue;
    if (itemClass === "JUDGED" && issue !== "over_max_bytes") continue;
    affected.set(file, issue);
  }
  return affected;
}

function issueReason(issue: FileIssue): CheckCannotEvaluateReason {
  if (issue === "over_max_bytes" || issue === "not_scanned") return "FILE_SKIPPED";
  return issue;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
