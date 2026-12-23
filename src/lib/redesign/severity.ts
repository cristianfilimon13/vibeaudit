import type { Grade, Severity } from "@/lib/redesign/tokens";

export const severities = ["info", "low", "medium", "high", "critical"] as const;
export const severitiesWorstFirst = ["critical", "high", "medium", "low", "info"] as const;
export const severitiesWorstFirstNoInfo = ["critical", "high", "medium", "low"] as const;

export type SeverityKey = (typeof severities)[number];
export type SeverityCounts = Partial<Record<SeverityKey | Uppercase<SeverityKey>, number>>;

export interface SeverityCell {
  severity: SeverityKey;
  label: string;
  count: number;
  percentage: number;
}

const labels: Record<SeverityKey, string> = {
  info: "Info",
  low: "Low",
  medium: "Medium",
  high: "High",
  critical: "Critical",
};

export function normalizeSeverity(severity: string): SeverityKey {
  const normalized = severity.toLowerCase();
  if (severities.includes(normalized as SeverityKey)) {
    return normalized as SeverityKey;
  }
  return "info";
}

/**
 * The severity the grade uses: the reviewer's when the refinement set one, else
 * the auditor's. The severity mix, the filter chips, the filter, the row badge
 * and the list order all read this one, so they always agree.
 */
export function effectiveSeverity(finding: {
  severity: string;
  reviewedSeverity?: string | null;
}): string {
  return finding.reviewedSeverity ?? finding.severity;
}

/**
 * The auditor's severity when the reviewer changed it, else null. The row shows
 * it beside the reviewed severity, so a MEDIUM badge on a ref like "H-02" does
 * not read as a contradiction.
 */
export function changedAuditorSeverity(finding: {
  severity: string;
  reviewedSeverity?: string | null;
}): string | null {
  if (!finding.reviewedSeverity) return null;
  return normalizeSeverity(finding.reviewedSeverity) === normalizeSeverity(finding.severity)
    ? null
    : finding.severity;
}

export function severityLabel(severity: string): string {
  return labels[normalizeSeverity(severity)];
}

/** Worst severity first. Equal severities keep their input order. */
export function sortBySeverityWorstFirst<T>(
  items: readonly T[],
  severityOf: (item: T) => string
): T[] {
  const rank = (item: T) => severitiesWorstFirst.indexOf(normalizeSeverity(severityOf(item)));
  return [...items].sort((a, b) => rank(a) - rank(b));
}

export function severityCount(counts: SeverityCounts | undefined, severity: SeverityKey) {
  return Math.max(
    0,
    Number(counts?.[severity] ?? counts?.[severity.toUpperCase() as Uppercase<SeverityKey>] ?? 0)
  );
}

export function severityCells(counts: SeverityCounts | undefined): SeverityCell[] {
  const total = severitiesWorstFirst.reduce((sum, severity) => sum + severityCount(counts, severity), 0);

  return severitiesWorstFirst.map((severity) => {
    const count = severityCount(counts, severity);
    return {
      severity,
      label: labels[severity],
      count,
      percentage: total === 0 ? 0 : (count / total) * 100,
    };
  });
}

export function severityCellsNoInfo(counts: SeverityCounts | undefined): SeverityCell[] {
  const total = severitiesWorstFirstNoInfo.reduce(
    (sum, severity) => sum + severityCount(counts, severity),
    0
  );

  return severitiesWorstFirstNoInfo.map((severity) => {
    const count = severityCount(counts, severity);
    return {
      severity,
      label: labels[severity],
      count,
      percentage: total === 0 ? 0 : (count / total) * 100,
    };
  });
}

export function infoCount(counts: SeverityCounts | undefined) {
  return severityCount(counts, "info");
}

export function scoreToGrade(score: number): Grade {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

export function gradeToScore(grade: string | null | undefined): number {
  const first = grade?.[0]?.toUpperCase();
  if (first === "A") return 95;
  if (first === "B") return 85;
  if (first === "C") return 75;
  if (first === "D") return 65;
  return 40;
}

export function gradeRank(grade: string | null | undefined) {
  return { F: 0, E: 0, D: 1, C: 2, B: 3, A: 4 }[scoreToGrade(gradeToScore(grade))];
}

export interface SortableDomain {
  grade?: string | null;
  score?: number | null;
  findingCount?: number | null;
  count?: number | null;
  domain?: string | null;
  label?: string | null;
}

export function compareDomainsWorstFirst(a: SortableDomain, b: SortableDomain) {
  const aScore = a.score ?? gradeToScore(a.grade);
  const bScore = b.score ?? gradeToScore(b.grade);

  if (aScore !== bScore) return aScore - bScore;

  const aFindings = a.findingCount ?? a.count ?? 0;
  const bFindings = b.findingCount ?? b.count ?? 0;
  if (aFindings !== bFindings) return bFindings - aFindings;

  return (a.label ?? a.domain ?? "").localeCompare(b.label ?? b.domain ?? "");
}

export type { Grade, Severity };
