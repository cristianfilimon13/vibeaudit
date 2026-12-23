"use client";

import { CoverageNotice } from "@/components/audit/coverage-notice";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import type { AuditDomain, AuditRunStatus } from "@/generated/prisma";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { isTerminalStatus } from "@/lib/audit/run-statuses";
import type { CleanupEffort } from "@/lib/findings/grade";
import { cn } from "@/lib/utils";

export interface GradeHeadlineCounts {
  CRITICAL?: number;
  HIGH?: number;
  MEDIUM?: number;
  LOW?: number;
  INFO?: number;
}

/**
 * What to do next. Pass `coverageComplete: false` for a completed run that left
 * domains out: zero findings then say nothing about those domains.
 */
export function buildGradeHeadlineAction(
  counts: GradeHeadlineCounts | null | undefined,
  runStatus: AuditRunStatus,
  coverageComplete = true,
): string {
  if (!counts) {
    return "Check findings to see where to start.";
  }

  const critical = counts.CRITICAL ?? 0;
  const high = counts.HIGH ?? 0;
  const medium = counts.MEDIUM ?? 0;
  const low = counts.LOW ?? 0;
  const info = counts.INFO ?? 0;

  if (critical > 0) {
    return `${critical} critical ${critical === 1 ? "finding" : "findings"} to fix before you ship.`;
  }
  if (high > 0) {
    return `${high} high-severity ${high === 1 ? "finding needs" : "findings need"} attention next.`;
  }
  if (medium > 0) {
    return `${medium} medium-severity ${medium === 1 ? "finding is" : "findings are"} worth cleaning up next.`;
  }
  if (low > 0) {
    return `${low} low-severity ${low === 1 ? "finding is" : "findings are"} still on the check-up.`;
  }
  if (info > 0) {
    return `${info} ${info === 1 ? "note is" : "notes are"} left from this check-up.`;
  }
  // Zero findings only means "all clear" once the run is COMPLETED. Before
  // that, no domain has reported yet, or the run stopped before any did.
  if (runStatus !== "COMPLETED") {
    return isTerminalStatus(runStatus)
      ? "This check-up stopped before any findings came in."
      : "Check-up in progress — findings show up as each area finishes.";
  }
  if (!coverageComplete) return "No findings in the domains that were audited.";
  // All-clear celebratory state — every active finding has been
  // verified fixed (or the check-up was clean). Factual, on brand, no hype.
  return "Clean bill of health — nothing left to fix.";
}

export function GradeHeadline({
  grade,
  cleanupEffort,
  counts,
  runStatus,
  coverage,
  domainHref,
  className,
}: {
  grade: string | null;
  cleanupEffort: CleanupEffort | null;
  counts?: GradeHeadlineCounts | null;
  runStatus: AuditRunStatus;
  /** How much of the run was audited. The all-clear line needs a complete one. */
  coverage: RunCoverage | null | undefined;
  /** On a partial run, links each domain that was not audited. */
  domainHref?: (domain: AuditDomain) => string;
  className?: string;
}) {
  const action = buildGradeHeadlineAction(counts, runStatus, coverage?.complete === true);

  // A partial run has no grade and no effort: the coverage stands in their place.
  if (coverage && !coverage.complete) {
    return (
      <div className={cn("space-y-2", className)}>
        <CoverageNotice coverage={coverage} hrefFor={domainHref} />
        <p className="px-3 text-sm font-medium text-foreground">{action}</p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 rounded-[10px] border bg-muted/30 px-3 py-2",
        className,
      )}
    >
      <GradePill grade={grade} size="md" />
      <p className="text-sm font-medium text-foreground">{action}</p>
      <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
        Cleanup
      </span>
      <EffortBadge effort={cleanupEffort} size="sm" />
    </div>
  );
}
