"use client";

import { cn } from "@/lib/utils";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { OFF_MAIN_SHORT_NOTE } from "@/lib/audit/run-source-label";
import { formatRunDate } from "@/lib/redesign/format";
import type { CleanupEffort } from "@/lib/findings/grade";
import type { SeverityCounts } from "@/lib/redesign/severity";
import { severitiesWorstFirst, severityCount } from "@/lib/redesign/severity";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { BigSeverityBar } from "@/components/redesign/primitives/severity-bar";

export interface RunCardData {
  id: string;
  runNumber: number;
  date: string | Date;
  // Of this run. A partial run has no grade, effort or score.
  coverage?: RunCoverage | null;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  score: number | null;
  findings: number | null;
  duration?: string;
  current?: boolean;
  // `branch@sha` of the code the run audited.
  source?: string | null;
  offMain?: boolean;
  // Left out when the caller has no counts: zeros would read as a clean audit.
  severityCounts?: SeverityCounts;
}

const severityLabels: Record<(typeof severitiesWorstFirst)[number], string> = {
  critical: "critical",
  high: "high",
  medium: "medium",
  low: "low",
  info: "info",
};

const severityDotClass: Record<(typeof severitiesWorstFirst)[number], string> = {
  critical: "bg-severity-critical",
  high: "bg-severity-high",
  medium: "bg-severity-medium",
  low: "bg-severity-low",
  info: "bg-severity-info",
};

export function RunCard({
  run,
  selected,
  onSelect,
  marker,
}: {
  run: RunCardData;
  selected?: boolean;
  onSelect?: (run: RunCardData) => void;
  marker?: "A" | "B";
}) {
  const partialCoverage = run.coverage && !run.coverage.complete ? run.coverage : null;
  // On a partial run, "0 findings" and an empty bar would read as a clean audit.
  const showsFindings = run.findings != null && (partialCoverage === null || run.findings > 0);
  const severityCounts = showsFindings ? run.severityCounts : undefined;
  const summary = [
    showsFindings ? `${run.findings} findings` : null,
    run.duration || "duration pending",
    partialCoverage === null && run.score != null ? `${run.score}/100` : null,
  ].filter((part) => part !== null);

  return (
    <button
      type="button"
      onClick={() => onSelect?.(run)}
      aria-pressed={Boolean(selected)}
      className={cn(
        "relative w-full rounded-[10px] p-3 text-left transition-colors hover:border-amber-500/60",
        selected
          ? "border-[1.5px] border-amber-500 bg-amber-500/[0.14]"
          : "border border-border bg-card"
      )}
    >
      <div className="flex items-start gap-3">
        {!partialCoverage && (
          <div className="flex flex-col items-center gap-1">
            <GradePill grade={run.grade} size="md" />
            <EffortBadge effort={run.cleanupEffort ?? null} size="sm" />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-mono text-xs">
              {formatRunDate(run.date, run.runNumber)}
            </span>
            {run.current && (
              <span className="rounded-[4px] bg-amber-500 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-ink-1000">
                CURRENT
              </span>
            )}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {summary.join(" · ")}
          </div>
          {(run.source || run.offMain) && (
            <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
              {[run.source, run.offMain ? OFF_MAIN_SHORT_NOTE : null].filter(Boolean).join(" · ")}
            </div>
          )}
        </div>
        {marker && selected && (
          <span className="rounded-[3px] bg-amber-500 px-2 py-[3px] font-mono text-[9.5px] font-semibold text-ink-1000">
            {marker}
          </span>
        )}
      </div>
      {/* No links in the message: the card is one button. */}
      <CoverageNotice coverage={partialCoverage} className="mt-3" />
      {severityCounts && (
        <>
          <BigSeverityBar counts={severityCounts} height={11} className="mt-3" />
          <div className="mt-2 grid grid-cols-4 gap-1 font-mono text-[10px] text-muted-foreground">
            {severitiesWorstFirst.filter((severity) => severity !== "info").map((severity) => {
              const count = severityCount(severityCounts, severity);
              return (
                <span
                  key={severity}
                  className={cn("inline-flex items-center gap-1 truncate", count === 0 && "opacity-40")}
                >
                  <span className={cn("h-1.5 w-1.5 rounded-[1.5px]", severityDotClass[severity])} />
                  <span>{count} {severityLabels[severity]}</span>
                </span>
              );
            })}
          </div>
        </>
      )}
    </button>
  );
}
