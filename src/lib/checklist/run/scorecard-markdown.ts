/**
 * The body of a COMPILED domain's `AuditResult.markdownRaw`.
 *
 * Not model output: a rendered scorecard (the check list + its evidence), so
 * every surface that reads `markdownRaw` (report, export, share) still has a
 * body. Pure. The caller passes the result through `redactSecrets` before the
 * write — the evidence quotes client code.
 */
import type { CheckCannotEvaluateReason, CheckResultStatus, FindingSeverity } from "@/generated/prisma";
import type { CheckEvidenceEntry } from "@/lib/checklist/types";

export type ChecklistSummary = {
  pass: number;
  fail: number;
  cannotEvaluate: number;
  notApplicable: number;
  skipped: number;
  incomplete: boolean;
  previousFail: number;
};

export type ScorecardCheck = {
  checkKey: string;
  intent: string;
  criterion: string;
  severity: FindingSeverity;
  class: "COMPILED" | "PARTIAL" | "JUDGED";
  standardRefs: string[];
  status: CheckResultStatus;
  reason: CheckCannotEvaluateReason | null;
  elementsExamined: number;
  elementsExpected: number | null;
  elementsFailed: number;
  elementsExempted: number;
  coverageFlag: boolean;
  carriedFailFromRunId: string | null;
  evidence: CheckEvidenceEntry[];
};

export type ScorecardInput = {
  domain: string;
  checklistVersion: number;
  catalogVersion: number;
  grade: string;
  summary: ChecklistSummary;
  checks: ScorecardCheck[];
};

/** Evidence entries shown per check in the markdown (the full list stays on CheckResult). */
export const SCORECARD_EVIDENCE_PER_CHECK = 10;
const SNIPPET_LINES = 12;

const STATUS_ORDER: Record<CheckResultStatus, number> = {
  FAIL: 0,
  CANNOT_EVALUATE: 1,
  PASS: 2,
  NOT_APPLICABLE: 3,
  SKIPPED: 4,
};

const STATUS_LABEL: Record<CheckResultStatus, string> = {
  FAIL: "FAIL",
  CANNOT_EVALUATE: "CANNOT EVALUATE",
  PASS: "PASS",
  NOT_APPLICABLE: "NOT APPLICABLE",
  SKIPPED: "SKIPPED",
};

export function renderScorecardMarkdown(input: ScorecardInput): string {
  const { summary } = input;
  const lines: string[] = [
    `# ${input.domain} — compiled checklist`,
    "",
    `Checklist v${input.checklistVersion} (catalog v${input.catalogVersion}). Grade: ${input.grade}.`,
    "",
    "> This domain ran on the project's approved checklist, not on an open LLM audit. " +
      "The grade comes only from failed checks (each failed element is a finding). " +
      "A check that cannot be evaluated never raises the grade: when it failed on the previous run, that failure is carried forward.",
    "",
    "| Result | Checks |",
    "|---|---|",
    `| Pass | ${summary.pass} |`,
    `| Fail | ${summary.fail} |`,
    `| Cannot evaluate | ${summary.cannotEvaluate} |`,
    `| Not applicable | ${summary.notApplicable} |`,
    `| Skipped | ${summary.skipped} |`,
    "",
  ];
  if (summary.incomplete) {
    lines.push(
      "> **Incomplete:** at least one CRITICAL or HIGH check could not be evaluated, so this grade may be better than the code.",
      ""
    );
  }
  if (summary.previousFail > 0) {
    lines.push(
      `> ${summary.previousFail} check(s) could not be evaluated and keep the previous run's failure.`,
      ""
    );
  }

  lines.push("## Checks", "");
  const checks = [...input.checks].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || compareText(a.checkKey, b.checkKey)
  );
  for (const check of checks) lines.push(...renderCheck(check));
  return lines.join("\n").trimEnd() + "\n";
}

function renderCheck(check: ScorecardCheck): string[] {
  const reason = check.reason ? ` (${check.reason})` : "";
  const lines = [
    `### ${STATUS_LABEL[check.status]}${reason} — ${check.checkKey}: ${oneLine(check.intent)}`,
    "",
    `Severity ${check.severity} · class ${check.class}${check.standardRefs.length > 0 ? ` · ${check.standardRefs.join(", ")}` : ""}`,
    "",
    `Criterion: ${oneLine(check.criterion)}`,
    "",
  ];
  if (check.status !== "NOT_APPLICABLE" && check.status !== "SKIPPED") {
    const expected = check.elementsExpected === null ? "unknown" : String(check.elementsExpected);
    lines.push(
      `Elements examined ${check.elementsExamined} of ${expected} expected; failed ${check.elementsFailed}; exempted ${check.elementsExempted}.` +
        (check.coverageFlag ? " Low coverage: the check saw fewer than half of the expected elements." : ""),
      ""
    );
  }
  if (check.carriedFailFromRunId) {
    lines.push(`Failure carried forward from run ${check.carriedFailFromRunId}.`, "");
  }

  const shown = check.evidence.slice(0, SCORECARD_EVIDENCE_PER_CHECK);
  for (const entry of shown) {
    const flags = [
      entry.exempt ? `accepted risk${entry.acceptedRiskId ? ` ${entry.acceptedRiskId}` : ""}` : null,
      entry.exemptionExpired ? "exemption expired" : null,
      entry.reconfirm ? "to reconfirm" : null,
    ].filter(Boolean);
    const location = entry.lineNumber > 0 ? `${entry.filePath}:${entry.lineNumber}` : entry.filePath;
    lines.push(`- ${inlineLocation(location)} — ${entry.verdict}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}`);
    if (entry.judgeReason) lines.push(`  - Reason: ${oneLine(entry.judgeReason)}`);
    if (entry.snippet) {
      const snippet = entry.snippet.split(/\r?\n/).slice(0, SNIPPET_LINES).join("\n");
      lines.push("", "  ```", ...snippet.split("\n").map((line) => `  ${line.replace(/```/g, "ˋˋˋ")}`), "  ```");
    }
  }
  if (check.evidence.length > shown.length) {
    lines.push(`- … ${check.evidence.length - shown.length} more element(s) in the check's evidence.`);
  }
  lines.push("");
  return lines;
}

function inlineLocation(location: string): string {
  let longest = 0;
  for (const [run] of location.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  const delimiter = "`".repeat(longest + 1);
  return `${delimiter} ${location.replace(/[\r\n]/g, " ")} ${delimiter}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
