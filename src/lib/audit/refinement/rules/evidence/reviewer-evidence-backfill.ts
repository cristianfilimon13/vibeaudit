import { redactSecrets } from "@/lib/audit/secret-redaction";
import { safeReadText } from "@/lib/audit/static-analyzers/safe-read";
import { truncateForReviewer } from "../reviewer/snippet";
import type { QualityRule } from "../types";

// How many lines on each side of the reported line to include in a
// line-precise backfill. Wide enough to give real context, small enough to
// stay well under REVIEWER_SNIPPET_CHAR_LIMIT for normal source lines.
const LINE_CONTEXT = 5;

/**
 * Builds real, deterministic reviewer evidence instead of the previous
 * design where the reviewer verified a claim against `title + description`
 * (i.e. itself). Runs last in the `evidence` phase, after absence-claim
 * detection and the path/line existence checks, so it can rely on their
 * output instead of re-deriving it.
 *
 * Priority per finding (Option A+):
 *   1. Already CONTRADICTED — selector excludes it anyway, nothing to do.
 *   2. Absence claim — a verbatim citation can never prove something is
 *      missing, so it's always skipped from the reviewer, even if a
 *      codeSnippet happens to be present.
 *   3. Real codeSnippet already present — left completely untouched.
 *   4. filePath + lineNumber — line-precise backfill (±LINE_CONTEXT window).
 *   5. filePath only — whole-file backfill, truncated.
 *   6. Nothing obtainable (no path, or the read failed) — explicit skip.
 *      Never falls back to title+description; that mirror-snippet is the
 *      bug this rule exists to remove.
 */
export const reviewerEvidenceBackfillRule: QualityRule = {
  id: "evidence.reviewer_evidence_backfill",
  version: "1.0.0",
  phase: "evidence",
  async run(ctx) {
    let touched = 0;
    // Redacted lines per file path, for this run only. Several findings often
    // point at the same file; each file is read and redacted once.
    const redactedLines = new Map<string, string[]>();

    for (const finding of ctx.findings) {
      if (finding.qualityStatus === "CONTRADICTED") continue;

      const pathStatus =
        typeof finding.sourceMetadata?.pathStatus === "string"
          ? finding.sourceMetadata.pathStatus
          : null;
      if (pathStatus === "absence_claim") {
        markSkip(finding, "skip_absence_claim", "skipped_absence_claim");
        touched += 1;
        continue;
      }

      if (finding.codeSnippet) continue;

      if (finding.filePath && finding.lineNumber) {
        const lines = await readRedactedLines(ctx.repoPath, finding.filePath, redactedLines);
        if (lines) {
          const start = Math.max(0, finding.lineNumber - 1 - LINE_CONTEXT);
          const end = Math.min(lines.length, finding.lineNumber + LINE_CONTEXT);
          const { snippet, sourceLength } = truncateForReviewer(lines.slice(start, end).join("\n"));
          finding.reviewerEvidence = snippet;
          finding.reviewerEvidenceSourceLength = sourceLength;
          finding.reviewerEvidenceSource = "line_backfill";
          appendEvidenceCheck(finding, "reviewer_evidence_line_backfill");
          touched += 1;
          continue;
        }
      } else if (finding.filePath) {
        const lines = await readRedactedLines(ctx.repoPath, finding.filePath, redactedLines);
        if (lines) {
          const { snippet, sourceLength } = truncateForReviewer(lines.join("\n"));
          finding.reviewerEvidence = snippet;
          finding.reviewerEvidenceSourceLength = sourceLength;
          finding.reviewerEvidenceSource = "file_backfill";
          appendEvidenceCheck(finding, "reviewer_evidence_file_backfill");
          touched += 1;
          continue;
        }
      }

      markSkip(finding, "skip_no_evidence", "skipped_no_evidence");
      touched += 1;
    }

    return {
      ruleId: "evidence.reviewer_evidence_backfill",
      phase: "evidence",
      findingsTouched: touched,
    };
  },
};

/**
 * The file's lines, redacted as one text before any cut, so a window never
 * splits a secret. Redaction keeps the line count: no pattern crosses
 * whitespace. Returns null when the file cannot be read (missing, outside the
 * repo, too large, binary); the caller marks the finding as a skip.
 */
async function readRedactedLines(
  repoPath: string,
  filePath: string,
  cache: Map<string, string[]>
): Promise<string[] | null> {
  const cached = cache.get(filePath);
  if (cached) return cached;
  const result = await safeReadText(repoPath, filePath);
  if (!result.ok) return null;
  const lines = (redactSecrets(result.content).value ?? result.content).split("\n");
  cache.set(filePath, lines);
  return lines;
}

function markSkip(
  finding: {
    reviewerEvidenceSource: string | null;
    qualityReasons: string[];
    sourceMetadata: Record<string, unknown> | null;
  },
  source: "skip_no_evidence" | "skip_absence_claim",
  reason: string
) {
  finding.reviewerEvidenceSource = source;
  finding.qualityReasons = [
    ...new Set([...finding.qualityReasons, `reviewer.${reason}`]),
  ];
  appendEvidenceCheck(finding, source);
}

function appendEvidenceCheck(
  finding: { sourceMetadata: Record<string, unknown> | null },
  check: string
) {
  const existing = Array.isArray(finding.sourceMetadata?.evidenceChecks)
    ? (finding.sourceMetadata?.evidenceChecks as string[])
    : [];
  finding.sourceMetadata = {
    ...(finding.sourceMetadata ?? {}),
    evidenceChecks: [...existing, check],
  };
}
