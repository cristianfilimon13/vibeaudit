/**
 * The writes of the compiled branch.
 *
 *   - one `CheckResult` per item, written as soon as the item is decided (a
 *     `continueRun` skips the items already written);
 *   - per compiled domain, in one transaction: the `AuditResult { mode:
 *     COMPILED }` (scorecard body, grade from the open failures), one mirrored
 *     `Finding { source: CHECKLIST }` per failed element, and the domain's
 *     `CheckResult.auditResultId`.
 * The findings are mirrored from the STORED evidence, so a resumed run builds
 * the same domain result as an uninterrupted one. Every text that can quote
 * client code passes through `redactSecrets` before its first write.
 */
import {
  Prisma,
  type AuditDomain,
  type CheckCannotEvaluateReason,
  type CheckClass,
  type CheckResultStatus,
  type FindingSeverity,
} from "@/generated/prisma";
import { dedupeFindingRowsBySurrogate } from "@/lib/audit/fingerprint";
import { aggregateCounts, ceilingGrade, cleanupEffort } from "@/lib/findings/grade";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import { STATIC_ANALYZER_EVIDENCE_MAX_CHARS } from "@/lib/audit/static-analyzers/types";
import { needsDoubleVote } from "@/lib/checklist/judge/judge";
import type { CheckEvidenceEntry, ChecklistFindingMetadata, JudgeObservation } from "@/lib/checklist/types";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { gradeToScore } from "@/lib/redesign/severity";

import { readEvidence } from "./carry-forward";
import { checklistFingerprint } from "./fingerprint";
import { renderScorecardMarkdown, type ChecklistSummary, type ScorecardCheck } from "./scorecard-markdown";

/** `CheckResult.evidence` holds at most this many elements. */
export const EVIDENCE_MAX_ENTRIES = 50;
/** A domain has far fewer items; the cap only bounds the query. */
export const DOMAIN_RESULTS_TAKE = 1_000;
/** The mask `redactSecrets` writes; its presence marks a redacted text. */
const REDACTION_MARK = "***REDACTED***";

export type RunItem = {
  id: string;
  checkKey: string;
  domain: AuditDomain;
  intent: string;
  criterion: string;
  severity: FindingSeverity;
  class: CheckClass;
  standardRefs: string[];
  position: number;
};

export type CheckResultInput = {
  checklistRunId: string;
  itemId: string;
  status: CheckResultStatus;
  reason: CheckCannotEvaluateReason | null;
  elementsExamined: number;
  elementsExpected: number | null;
  elementsFailed: number;
  coverageFlag: boolean;
  carriedFailFromRunId: string | null;
  /** Unredacted; failed entries first. Capped and redacted here. */
  evidence: CheckEvidenceEntry[];
  durationMs: number | null;
};

/** Caps and redacts the evidence (≤50 entries, snippet ≤8k), keeping failed elements first. */
export function sanitizeEvidence(entries: CheckEvidenceEntry[]): CheckEvidenceEntry[] {
  const ordered = [
    ...entries.filter((entry) => entry.verdict === "FAIL"),
    ...entries.filter((entry) => entry.verdict !== "FAIL"),
  ].slice(0, EVIDENCE_MAX_ENTRIES);
  return ordered.map((entry) => {
    const next: CheckEvidenceEntry = {
      ...entry,
      snippet: redactText(entry.snippet).slice(0, STATIC_ANALYZER_EVIDENCE_MAX_CHARS),
    };
    if (entry.judgeReason !== undefined) next.judgeReason = redactText(entry.judgeReason);
    if (entry.judgeCitation !== undefined) next.judgeCitation = redactText(entry.judgeCitation);
    return next;
  });
}

export async function persistCheckResult(input: CheckResultInput): Promise<void> {
  const evidence = sanitizeEvidence(input.evidence);
  await prisma.checkResult.create({
    data: {
      checklistRunId: input.checklistRunId,
      itemId: input.itemId,
      status: input.status,
      cannotEvaluateReason: input.reason,
      elementsExamined: input.elementsExamined,
      elementsExpected: input.elementsExpected,
      elementsFailed: input.elementsFailed,
      elementsExempted: evidence.filter((entry) => entry.exempt).length,
      coverageFlag: input.coverageFlag,
      carriedFailFromRunId: input.carriedFailFromRunId,
      evidence: evidence as unknown as Prisma.InputJsonValue,
      durationMs: input.durationMs,
    },
  });
}

export async function persistObservations(input: {
  checklistRunId: string;
  itemId: string;
  domain: AuditDomain;
  observations: JudgeObservation[];
}): Promise<void> {
  if (input.observations.length === 0) return;
  await prisma.checklistObservation.createMany({
    data: input.observations.map((observation) => ({
      checklistRunId: input.checklistRunId,
      itemId: input.itemId,
      domain: input.domain,
      title: redactText(observation.title),
      description: redactText(observation.description),
      filePath: observation.filePath ?? null,
      lineNumber: observation.lineNumber ?? null,
      severityHint: observation.severityHint ?? null,
    })),
  });
}

type StoredResult = {
  id: string;
  itemId: string;
  status: CheckResultStatus;
  cannotEvaluateReason: CheckCannotEvaluateReason | null;
  elementsExamined: number;
  elementsExpected: number | null;
  elementsFailed: number;
  elementsExempted: number;
  coverageFlag: boolean;
  carriedFailFromRunId: string | null;
  evidence: unknown;
};

export type MirroredFinding = {
  severity: FindingSeverity;
  status: "OPEN" | "ACCEPTED_RISK";
  source: "CHECKLIST";
  category: string;
  title: string;
  description: string;
  filePath: string;
  lineNumber: number | null;
  codeSnippet: string | null;
  acceptedRiskId: string | null;
  sourceMetadata: ChecklistFindingMetadata;
  fingerprint: string;
  reviewerVerdict: "VERIFIED" | null;
  redactionApplied: boolean;
};

/** Pure: the mirrored findings of one stored check result. */
export function mirrorFindings(item: RunItem, result: Pick<StoredResult, "status" | "carriedFailFromRunId" | "evidence">): MirroredFinding[] {
  const carried = result.status === "CANNOT_EVALUATE" && result.carriedFailFromRunId !== null;
  if (result.status !== "FAIL" && !carried) return [];
  // A judged FAIL is verified exactly when it took the double vote (CRITICAL / HIGH).
  const verified = item.class === "COMPILED" || needsDoubleVote(item.severity);
  return readEvidence(result.evidence)
    .filter((entry) => entry.verdict === "FAIL")
    .map((entry) => {
      const description = redactSecrets(findingDescription(item, entry, carried));
      const snippet = redactSecrets(entry.snippet || null);
      const metadata: ChecklistFindingMetadata = {
        checkKey: item.checkKey,
        itemId: item.id,
        elementKey: entry.elementKey,
        class: item.class,
        standardRefs: item.standardRefs,
        ...(carried ? { carriedFromCannotEvaluate: true } : {}),
      };
      return {
        severity: item.severity,
        status: entry.exempt ? "ACCEPTED_RISK" : "OPEN",
        source: "CHECKLIST",
        category: item.domain,
        title: `${item.checkKey}: ${oneLine(item.intent)}`.slice(0, 500),
        description: description.value ?? "",
        filePath: entry.filePath,
        lineNumber: entry.lineNumber > 0 ? entry.lineNumber : null,
        codeSnippet: snippet.value,
        acceptedRiskId: entry.exempt ? (entry.acceptedRiskId ?? null) : null,
        sourceMetadata: metadata,
        fingerprint: checklistFingerprint(item.checkKey, entry.elementKey),
        reviewerVerdict: verified ? "VERIFIED" : null,
        redactionApplied:
          description.changed ||
          snippet.changed ||
          entry.snippet.includes(REDACTION_MARK) ||
          (entry.judgeReason ?? "").includes(REDACTION_MARK),
      };
    });
}

function findingDescription(item: RunItem, entry: CheckEvidenceEntry, carried: boolean): string {
  const parts = [`Failed check ${item.checkKey}. Criterion: ${oneLine(item.criterion)}`];
  if (entry.judgeReason) parts.push(`Judge: ${oneLine(entry.judgeReason)}`);
  if (entry.exemptionExpired) parts.push("The accepted risk on this element has expired.");
  if (entry.reconfirm) parts.push("The check was removed from the checklist and the removal expired: reconfirm it.");
  if (carried) {
    parts.push("This run could not evaluate the check, so the failure from the previous run is kept.");
  }
  return parts.join("\n\n");
}

export function checklistSummaryOf(items: Map<string, RunItem>, results: StoredResult[]): ChecklistSummary {
  const summary: ChecklistSummary = {
    pass: 0,
    fail: 0,
    cannotEvaluate: 0,
    notApplicable: 0,
    skipped: 0,
    incomplete: false,
    previousFail: 0,
  };
  for (const result of results) {
    const item = items.get(result.itemId);
    switch (result.status) {
      case "PASS":
        summary.pass += 1;
        break;
      case "FAIL":
        summary.fail += 1;
        break;
      case "CANNOT_EVALUATE":
        summary.cannotEvaluate += 1;
        if (result.carriedFailFromRunId) summary.previousFail += 1;
        if (item && needsDoubleVote(item.severity)) summary.incomplete = true;
        break;
      case "NOT_APPLICABLE":
        summary.notApplicable += 1;
        break;
      case "SKIPPED":
        summary.skipped += 1;
        break;
    }
  }
  return summary;
}

/**
 * Writes the COMPILED `AuditResult` of one domain from its stored check
 * results, mirrors the failed elements as findings and links the results.
 */
export async function persistCompiledDomain(input: {
  auditRunId: string;
  checklistRunId: string;
  prompt: { id: string; domain: AuditDomain };
  checklistVersion: number;
  catalogVersion: number;
  /** The domain's items (runnable or not), keyed by id. */
  items: Map<string, RunItem>;
  durationMs: number;
}): Promise<{ auditResultId: string; grade: string; findings: number }> {
  const results: StoredResult[] = await prisma.checkResult.findMany({
    where: { checklistRunId: input.checklistRunId, itemId: { in: [...input.items.keys()] } },
    select: {
      id: true,
      itemId: true,
      status: true,
      cannotEvaluateReason: true,
      elementsExamined: true,
      elementsExpected: true,
      elementsFailed: true,
      elementsExempted: true,
      coverageFlag: true,
      carriedFailFromRunId: true,
      evidence: true,
    },
    take: DOMAIN_RESULTS_TAKE,
  });
  results.sort((a, b) => (input.items.get(a.itemId)?.position ?? 0) - (input.items.get(b.itemId)?.position ?? 0));

  const findings = dedupeFindingRowsBySurrogate(
    results.flatMap((result) => {
      const item = input.items.get(result.itemId);
      return item ? mirrorFindings(item, result) : [];
    })
  );
  const counts = aggregateCounts(findings.filter((finding) => finding.status === "OPEN"));
  const grade = ceilingGrade(counts);
  const summary = checklistSummaryOf(input.items, results);

  const checks: ScorecardCheck[] = results.flatMap((result) => {
    const item = input.items.get(result.itemId);
    if (!item) return [];
    return [
      {
        checkKey: item.checkKey,
        intent: item.intent,
        criterion: item.criterion,
        severity: item.severity,
        class: item.class,
        standardRefs: item.standardRefs,
        status: result.status,
        reason: result.cannotEvaluateReason,
        elementsExamined: result.elementsExamined,
        elementsExpected: result.elementsExpected,
        elementsFailed: result.elementsFailed,
        elementsExempted: result.elementsExempted,
        coverageFlag: result.coverageFlag,
        carriedFailFromRunId: result.carriedFailFromRunId,
        evidence: readEvidence(result.evidence),
      },
    ];
  });
  const markdown = renderScorecardMarkdown({
    domain: input.prompt.domain,
    checklistVersion: input.checklistVersion,
    catalogVersion: input.catalogVersion,
    grade,
    summary,
    checks,
  });
  const markdownRaw = redactText(markdown);

  const auditResultId = await prisma.$transaction(async (tx) => {
    const result = await tx.auditResult.create({
      data: {
        auditRunId: input.auditRunId,
        auditPromptId: input.prompt.id,
        mode: "COMPILED",
        findingsCompleteAt: new Date(),
        markdownRaw,
        // `promptVersion` is an Int column: the checklist version number stands in
        // for the pinned "checklist-v<n>" label (the mode says it is a checklist).
        promptVersion: input.checklistVersion,
        durationMs: input.durationMs,
        grade,
        gradeRefined: grade,
        score: gradeToScore(grade),
        scoreRefined: gradeToScore(grade),
        cleanupEffort: cleanupEffort(counts, "domain"),
        refinedSeverityCounts: counts as unknown as Prisma.InputJsonValue,
        checklistSummary: summary as unknown as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    if (findings.length > 0) {
      await tx.finding.createMany({
        data: findings.map((finding) => ({
          ...finding,
          auditResultId: result.id,
          sourceMetadata: finding.sourceMetadata as unknown as Prisma.InputJsonValue,
        })),
      });
    }
    await tx.checkResult.updateMany({
      where: { id: { in: results.map((row) => row.id) } },
      data: { auditResultId: result.id },
    });
    return result.id;
  });

  log.info("[ChecklistRun] compiled domain persisted", {
    auditRunId: input.auditRunId,
    domain: input.prompt.domain,
    grade,
    checks: results.length,
    findings: findings.length,
  });
  return { auditResultId, grade, findings: findings.length };
}

function redactText(text: string): string {
  return redactSecrets(text).value ?? "";
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
