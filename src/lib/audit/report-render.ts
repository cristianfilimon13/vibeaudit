import { zipSync, strToU8 } from "fflate";

import type { AuditDomain, Prisma } from "@/generated/prisma";
import { buildFilename, buildZipFilename } from "@/lib/audit-export";
import { notAuditedReason, type RunCoverage } from "@/lib/audit/coverage-message";
import { publicFailureReason } from "@/lib/audit/domain-failure";
import {
  COVERAGE_RESULT_SELECT,
  isEvaluatedResult,
  newestResultPerDomain,
  runCoverage,
  type CoverageIdentity,
  type CoverageResult,
} from "@/lib/audit/run-coverage";
import { summaryWithoutTables } from "@/lib/audit/summary-prose";
import { DOMAIN_META } from "@/lib/domain-labels";
import {
  emptySeverityCount,
  severityOrder,
  type CleanupEffort,
  type SeverityCount,
  type SeverityLevel,
} from "@/lib/findings/grade";
import { deriveLiveGrade, isGradeBearing, type LiveGradeFinding } from "@/lib/findings/live-grade";
import { changedAuditorSeverity, effectiveSeverity } from "@/lib/redesign/severity";
import {
  groupIntoTiers,
  isNewFinding,
  resolvedFixedTag,
  tierOf,
  type FindingTier,
} from "@/lib/findings/tiers";

export interface RenderFinding {
  id?: string;
  findingRef?: string | null;
  severity: string;
  // The reviewer's severity. When set, the report prints, counts, sorts and
  // filters on it, like the domain page.
  reviewedSeverity?: string | null;
  status?: string | null;
  lineageStatus?: string | null;
  title: string;
  description: string;
  filePath?: string | null;
  lineNumber?: number | null;
  codeSnippet?: string | null;
  suggestion?: string | null;
}

export interface RenderDomainInput {
  domain: string;
  grade: string | null;
  score: number | null;
  cleanupEffort: CleanupEffort | string | null;
  summary: string | null;
  findings: RenderFinding[];
  // A filtered export lists only these severities. The grade and the counts
  // still cover every finding in `findings`.
  severityFilter?: readonly SeverityLevel[];
  // The coverage of the whole run. It also says whether this domain was audited:
  // the report of a domain in `notEvaluated` prints no grade, score or effort.
  coverage: RunCoverage;
  // The public failure text of a domain whose audit failed.
  failureReason?: string | null;
  meta: {
    isComparative: boolean;
    completedAt?: Date | string | null;
  };
}

export interface CompileRunExportFinding extends RenderFinding {
  visibleInReport?: boolean;
}

export interface CompileRunExportResult extends CoverageResult {
  markdownRaw: string;
  summary?: string | null;
  auditPrompt: {
    domain: AuditDomain;
    name?: string | null;
  };
  findings: CompileRunExportFinding[];
}

export interface CompileRunExportRun {
  previousRunId?: string | null;
  completedAt?: Date | string | null;
  /** The stored `AuditRun.phasePlan`, as read from the database. */
  phasePlan: unknown;
  refinementRun?: {
    status: string;
  } | null;
  results: CompileRunExportResult[];
}

/**
 * The `results` block that the export route (`runs/[id]/export`) selects from
 * Prisma. It sits beside the `CompileRunExport*` input contract it must satisfy,
 * so a missing required field fails the type check. An optional field, such as
 * `visibleInReport`, does not: leave it out and the export shows hidden findings.
 * Its severity counts (`runs/[id]/export/severity-counts`) come from
 * `countExportSeverities` below.
 * `reviewedSeverity` is the field that previously drifted: the grade, the counts,
 * the order, the severity filter and each finding's `Severity:` line all use
 * `reviewedSeverity ?? severity`, like the domain page.
 * `markdownRaw` is here only for the public failure text of a failed domain.
 */
export const exportResultsSelect = {
  where: { deletedAt: null }, // Live results only
  select: {
    ...COVERAGE_RESULT_SELECT,
    markdownRaw: true,
    summary: true,
    auditPrompt: { select: { domain: true, name: true } },
    findings: {
      where: { deletedAt: null }, // Exclude soft-deleted findings
      select: {
        id: true,
        findingRef: true,
        severity: true,
        reviewedSeverity: true,
        status: true,
        title: true,
        description: true,
        filePath: true,
        lineNumber: true,
        codeSnippet: true,
        suggestion: true,
        lineageStatus: true,
        visibleInReport: true,
      },
      orderBy: [{ severity: "asc" }, { createdAt: "desc" }],
    },
  },
  orderBy: { auditPrompt: { domain: "asc" } },
} satisfies Prisma.AuditRun$resultsArgs;

export interface DomainReport {
  domain: string;
  markdown: string;
  grade: string | null;
}

export interface DomainReportZip {
  filename: string;
  content: ArrayBuffer;
}

const TIER_LABELS: Record<FindingTier, string> = {
  active: "Active",
  accepted: "Accepted risk",
  falsePositive: "False positive",
  resolved: "Resolved / Fixed",
};

const RESOLVED_SECTION_NOTE =
  "These findings are resolved or fixed — listed here for completeness, not action.";

const NOT_AUDITED_FINDINGS_NOTE =
  "The audit of this domain did not finish. The findings below come from static analysis or an earlier run.";

export function renderDomainReport(input: RenderDomainInput): string {
  const label = DOMAIN_META[input.domain]?.label ?? input.domain;
  const notAudited = input.coverage.notEvaluated.find((entry) => entry.domain === input.domain);
  const filter = input.severityFilter;
  const listed = filter
    ? input.findings.filter((finding) => matchesSeverityFilter(finding, filter))
    : input.findings;
  // The summary counts only the grade-bearing (active)
  // findings so this line matches the live grade. Resolved/fixed findings are
  // still listed below under their tier — labelled "Active" to avoid the
  // surprise of a grade-A report headlined with a fixed CRITICAL.
  const gradeBearing = input.findings.filter(isGradeBearing);
  const counts = countSeverities(gradeBearing);
  // Without a grade, a row of zeros beside "Not audited" would read as clean.
  const showCounts = !notAudited || (listed.length > 0 && gradeBearing.length > 0);
  const lines: string[] = [
    `# ${label} Audit Report`,
    "",
    "> Text in this export comes from the model as written. Open it in a viewer that strips HTML.",
    "",
  ];

  if (!input.coverage.complete) {
    lines.push(formatRunCoverage(input.coverage), "");
  }

  if (notAudited) {
    lines.push(
      "Status: Not audited",
      `Reason: ${notAuditedReason(notAudited.outcome, input.failureReason ?? null)}`,
    );
    if (showCounts) {
      lines.push(`Active severity counts: ${formatSeverityCounts(counts)}`);
    }
  } else {
    lines.push(
      `Grade: ${input.grade ?? "N/A"}${input.score == null ? "" : ` (${input.score}/100)`}`,
      `Cleanup effort: ${input.cleanupEffort ?? "N/A"}`,
      `Active severity counts: ${formatSeverityCounts(counts)} (INFO excluded from grade)`,
    );
  }
  lines.push("");

  if (filter) {
    const note = `> Filtered export: lists only ${filter.join(", ")} findings.`;
    if (!notAudited) {
      lines.push(
        `${note} The grade and the severity counts cover the whole domain, not only this list.`,
        "",
      );
    } else if (showCounts) {
      lines.push(`${note} The severity counts cover the whole domain, not only this list.`, "");
    } else {
      lines.push(note, "");
    }
  }

  // The auditor's raw severity-count table would contradict the counts above.
  const summary = summaryWithoutTables(input.summary);
  if (summary) {
    if (input.meta.isComparative) {
      lines.push(
        "## New observations",
        "",
        "> Describes only findings newly surfaced in this run; the list below includes carried-over findings too.",
        "",
        summary,
        "",
      );
    } else {
      lines.push("## Summary", "", summary, "");
    }
  }

  if (listed.length === 0) {
    // On a domain that was not audited, an empty list proves nothing.
    if (!notAudited) {
      lines.push(
        filter
          ? "No findings at the selected severities in this domain."
          : "No active findings in this domain.",
        "",
      );
    }
    return lines.join("\n").trimEnd() + "\n";
  }

  if (notAudited) {
    lines.push(NOT_AUDITED_FINDINGS_NOTE, "");
  }

  const tiers = groupIntoTiers(listed);
  const orderedTiers: FindingTier[] = ["active", "accepted", "falsePositive", "resolved"];

  for (const tier of orderedTiers) {
    const findings = sortFindings(tiers[tier]);
    if (findings.length === 0) continue;

    lines.push(`## ${TIER_LABELS[tier]}`, "");

    if (tier === "resolved") {
      lines.push(RESOLVED_SECTION_NOTE, "");
    }

    for (const finding of findings) {
      lines.push(...renderFinding(finding), "");
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}

/**
 * The findings an export lists: the ones refinement left visible. When
 * refinement failed, every finding (the raw fallback).
 */
function exportVisibleFindings<T extends { visibleInReport?: boolean }>(
  findings: T[],
  unrefinedFallback: boolean,
): T[] {
  return unrefinedFallback
    ? findings
    : findings.filter((finding) => finding.visibleInReport !== false);
}

/**
 * Severity counts of the findings the export lists, at the severity the report
 * prints (the reviewer's, else the auditor's). A severity with 0 here is one a
 * filtered export has nothing for. Not the grade-bearing counts of the project
 * page: these include fixed, resolved and accepted-risk findings.
 */
export function countExportSeverities(run: {
  refinementRun?: { status: string } | null;
  results: (CoverageIdentity & {
    findings: { severity: string; reviewedSeverity?: string | null; visibleInReport?: boolean }[];
  })[];
}): SeverityCount {
  const unrefinedFallback = run.refinementRun?.status === "FAILED";
  const counts = emptySeverityCount();
  for (const result of newestResultPerDomain(run.results)) {
    for (const finding of exportVisibleFindings(result.findings, unrefinedFallback)) {
      counts[reportSeverity(finding)] += 1;
    }
  }
  return counts;
}

/**
 * The severity filter an export applies. All five severities, or none given,
 * is no filter: the export is the full report.
 */
export function exportSeverityFilter(
  severities: readonly SeverityLevel[] | undefined,
): readonly SeverityLevel[] | undefined {
  if (!severities || severities.length === 0) return undefined;
  return severityOrder.every((severity) => severities.includes(severity))
    ? undefined
    : severities;
}

/**
 * One report per domain of the run, also for a domain whose audit failed or that
 * has no result: its report says so instead of a grade. A severity filter leaves
 * out an audited domain with nothing to list. It never leaves out a domain that
 * was not audited: its absence would read as "nothing at this severity".
 */
export function compileRunExport(
  run: CompileRunExportRun,
  options: { domain?: AuditDomain; severities?: readonly SeverityLevel[] } = {},
): DomainReport[] {
  const unrefinedFallback = run.refinementRun?.status === "FAILED";
  const severityFilter = exportSeverityFilter(options.severities);
  const results = newestResultPerDomain(run.results);
  const coverage = runCoverage(run.phasePlan, results);
  const resultByDomain = new Map(results.map((result) => [result.auditPrompt.domain, result]));
  const domains = [
    ...new Set([...resultByDomain.keys(), ...coverage.notEvaluated.map(({ domain }) => domain)]),
  ]
    .filter((domain) => !options.domain || domain === options.domain)
    .sort((a, b) => domainRank(a) - domainRank(b));

  return domains.flatMap((domain) => {
    const result = resultByDomain.get(domain);
    const evaluated = result !== undefined && isEvaluatedResult(result);
    const findings = result ? exportVisibleFindings(result.findings, unrefinedFallback) : [];
    if (
      evaluated &&
      severityFilter &&
      !findings.some((finding) => matchesSeverityFilter(finding, severityFilter))
    ) {
      return [];
    }

    // Grade / score / cleanup effort derive live from the grade-bearing
    // set (visible + OPEN/RESOLVED) so the export reflects verified fixes, also
    // when refinement failed. The findings list below still shows every exported
    // finding, tiered.
    const live = evaluated
      ? deriveLiveGrade(
          [{ auditResultId: "domain", evaluated }],
          findings.map((finding) => ({ ...finding, auditResultId: "domain" })) as LiveGradeFinding[],
          { complete: false }, // One domain of the run: its overall grade is not read.
        ).domains.domain
      : null;
    const grade = live?.grade ?? null;

    return [
      {
        domain,
        grade,
        markdown: renderDomainReport({
          domain,
          grade,
          score: live?.score ?? null,
          cleanupEffort: live?.cleanupEffort ?? null,
          summary: evaluated ? (result.summary ?? null) : null,
          findings,
          severityFilter,
          coverage,
          failureReason: result ? publicFailureReason(result) : null,
          meta: {
            isComparative: run.previousRunId != null,
            completedAt: run.completedAt ?? null,
          },
        }),
      },
    ];
  });
}

export async function buildDomainReportZip(
  reports: DomainReport[],
  projectName: string,
  completedAt: Date | string | null,
  runNumber?: number | null,
  severityFilter?: readonly SeverityLevel[],
): Promise<DomainReportZip> {
  const date = formatReportDate(completedAt);
  const fileDate = new Date(`${date}T00:00:00.000Z`);

  // fflate per-file options take `mtime` (Date | number | string) in place of
  // JSZip's `{ date }` — same dated entries, same file names, no read/loadAsync
  // path (the unmaintained jszip read surface is retired with this swap).
  const files: Record<string, [Uint8Array, { mtime: Date }]> = {};
  for (const report of reports) {
    if (!report.markdown.trim()) continue;
    files[buildFilename(projectName, report.domain, date)] = [
      strToU8(report.markdown),
      { mtime: fileDate },
    ];
  }

  const zipped = zipSync(files);

  return {
    filename: buildZipFilename(projectName, date, runNumber, severityFilter),
    content: zipped.buffer as ArrayBuffer,
  };
}

// Every domain that was not audited, by code: the file must stand on its own.
function formatRunCoverage(coverage: RunCoverage): string {
  const notAudited = coverage.notEvaluated.map(({ domain }) => domain).join(", ");
  return `Run coverage: ${coverage.evaluated} of ${coverage.planned} domains audited. Not audited: ${notAudited}.`;
}

function countSeverities(findings: RenderFinding[]): SeverityCount {
  const counts = emptySeverityCount();
  for (const finding of findings) {
    counts[reportSeverity(finding)] += 1;
  }
  return counts;
}

function formatSeverityCounts(counts: SeverityCount): string {
  return severityOrder
    .map((severity) => `${severity}: ${counts[severity]}`)
    .join(" | ");
}

function sortFindings(findings: RenderFinding[]): RenderFinding[] {
  return [...findings].sort((a, b) => {
    const severityDelta =
      severityOrder.indexOf(reportSeverity(a)) - severityOrder.indexOf(reportSeverity(b));
    if (severityDelta !== 0) return severityDelta;

    return findingSortKey(a).localeCompare(findingSortKey(b));
  });
}

function renderFinding(finding: RenderFinding): string[] {
  const tag = findingTag(finding);
  const location = formatLocation(finding);
  const ref = finding.findingRef?.trim();
  const heading = ref ? `${ref} - ${finding.title}` : finding.title;
  // A ref like "H-02" on a MEDIUM line reads as a contradiction without the
  // auditor's severity beside it, as on the finding row.
  const auditorSeverity = changedAuditorSeverity(finding);
  const lines = [
    `### ${heading}${tag ? ` [${tag}]` : ""}`,
    "",
    `Severity: ${reportSeverity(finding)}${auditorSeverity ? ` (auditor: ${normalizeSeverity(auditorSeverity)})` : ""}`,
    `Location: ${location}`,
    "",
    "Description:",
    finding.description.trim(),
    "",
    "Suggestion:",
    finding.suggestion?.trim() || "No suggestion provided.",
    "",
    "Code snippet:",
    fencedCode(finding.codeSnippet?.trim() || "No code snippet provided."),
  ];

  return lines;
}

function findingTag(finding: RenderFinding): string | null {
  const resolvedTag = resolvedFixedTag(finding);
  if (resolvedTag) return resolvedTag.toUpperCase();
  if (isNewFinding(finding)) return "NEW";
  if (finding.lineageStatus === "CARRIED_OVER") return "CARRIED OVER";
  if (tierOf(finding) === "accepted") return "ACCEPTED RISK";
  if (tierOf(finding) === "falsePositive") return "FALSE POSITIVE";
  return null;
}

function findingSortKey(finding: RenderFinding): string {
  return finding.findingRef?.trim() || finding.title;
}

function formatLocation(finding: RenderFinding): string {
  if (!finding.filePath) return "N/A";
  if (finding.lineNumber == null) return finding.filePath;
  return `${finding.filePath}:${finding.lineNumber}`;
}

function fencedCode(code: string): string {
  const fenceLength = longestBacktickRun(code) + 1;
  const fence = "`".repeat(Math.max(3, fenceLength));
  return `${fence}text\n${code}\n${fence}`;
}

function longestBacktickRun(value: string): number {
  let longest = 0;
  let current = 0;

  for (const char of value) {
    if (char === "`") {
      current += 1;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }

  return longest;
}

// Filters on the severity the report prints on each finding, the one the
// domain page filters on.
function matchesSeverityFilter(
  finding: RenderFinding,
  filter: readonly SeverityLevel[],
): boolean {
  return filter.includes(reportSeverity(finding));
}

// The reviewer's severity, else the auditor's: the one the domain page shows.
function reportSeverity(finding: {
  severity: string;
  reviewedSeverity?: string | null;
}): SeverityLevel {
  return normalizeSeverity(effectiveSeverity(finding));
}

function normalizeSeverity(severity: string | null | undefined): SeverityLevel {
  const normalized = severity?.trim().toUpperCase();
  if (normalized && severityOrder.includes(normalized as SeverityLevel)) {
    return normalized as SeverityLevel;
  }
  return "INFO";
}

function domainRank(domain: string): number {
  const rank = Object.keys(DOMAIN_META).indexOf(domain);
  return rank === -1 ? Number.MAX_SAFE_INTEGER : rank;
}

export function formatReportDate(value: Date | string | null): string {
  if (!value) return new Date().toISOString().slice(0, 10);
  return new Date(value).toISOString().slice(0, 10);
}
