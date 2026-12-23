import type { SeverityCounts, SeverityKey } from "@/lib/redesign/severity";
import { effectiveSeverity, severities, normalizeSeverity } from "@/lib/redesign/severity";
import { tierOf, type FindingTierInput } from "@/lib/findings/tiers";
import { isGradeBearing, type GradeBearingStatusFinding } from "@/lib/findings/live-grade";

export function emptySeverityCounts(): Record<SeverityKey, number> {
  return { info: 0, low: 0, medium: 0, high: 0, critical: 0 };
}

export function aggregateSeverityCounts(
  items: Array<SeverityCounts | null | undefined>
) {
  const total = emptySeverityCounts();

  for (const counts of items) {
    if (!counts) continue;
    for (const severity of severities) {
      total[severity] += Number(
        counts[severity] ?? counts[severity.toUpperCase() as Uppercase<SeverityKey>] ?? 0
      );
    }
  }

  return total;
}

export function countsFromFindings(findings: Array<{ severity: string }>) {
  const counts = emptySeverityCounts();
  for (const finding of findings) {
    counts[normalizeSeverity(finding.severity)] += 1;
  }
  return counts;
}

/**
 * Counts only "active" findings — excludes FIXED, ACCEPTED_RISK, and
 * carried-over RESOLVED rows (the "Resolved / Fixed" and "Accepted risk" tiers).
 * Used for the severity-mix bar / filter chips so the headline numbers reflect
 * open work, not the initial scan total. Tiering source: `tierOf`.
 */
export function activeCountsFromFindings<
  T extends FindingTierInput & { severity: string },
>(findings: T[]) {
  return countsFromFindings(findings.filter((finding) => tierOf(finding) === "active"));
}

/**
 * Counts the grade-bearing set: visible OPEN/RESOLVED rows (`isGradeBearing`)
 * at `effectiveSeverity`. The filter chips use it, and the "graded findings"
 * headline uses it when the run has no live grade, so the two always agree.
 */
export function gradeBearingCountsFromFindings<
  T extends GradeBearingStatusFinding & { severity: string; reviewedSeverity?: string | null },
>(findings: T[]) {
  return countsFromFindings(
    findings
      .filter((finding) => isGradeBearing(finding))
      .map((finding) => ({ severity: effectiveSeverity(finding) }))
  );
}
