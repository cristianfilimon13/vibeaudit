"use client";

import { CheckCircle2, AlertTriangle, Sparkles } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export interface ComparisonSummary {
  resolvedCount: number;
  carriedCount: number;
  newCount: number;
}

/**
 * What changed since the previous run, as one strip at the foot of the run
 * hero. DESIGN.md: resolved and new counts never sit below the fold.
 */
export function ComparativeReportSections({
  comparisonSummary,
  className,
}: {
  comparisonSummary: ComparisonSummary;
  className?: string;
}) {
  return (
    <dl
      className={cn(
        "grid grid-cols-3 divide-x divide-border/60 rounded-[10px] border border-border/60",
        className
      )}
    >
      <CompareCount
        label="Resolved since last"
        icon={<CheckCircle2 aria-hidden="true" className="h-4 w-4" />}
        value={comparisonSummary.resolvedCount}
        className="text-grade-a"
      />
      <CompareCount
        label="Still present"
        icon={<AlertTriangle aria-hidden="true" className="h-4 w-4" />}
        value={comparisonSummary.carriedCount}
        className="text-amber-700 dark:text-amber-400"
      />
      <CompareCount
        label="New this run"
        icon={<Sparkles aria-hidden="true" className="h-4 w-4" />}
        value={comparisonSummary.newCount}
      />
    </dl>
  );
}

function CompareCount({
  label,
  icon,
  value,
  className,
}: {
  label: string;
  icon: ReactNode;
  value: number;
  className?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 px-4 py-3">
      <dt className="truncate font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </dt>
      <dd
        className={cn(
          "flex items-center gap-1.5 text-xl font-semibold leading-none tracking-tight-2 tabular-nums",
          className
        )}
      >
        {icon}
        <span>{value}</span>
      </dd>
    </div>
  );
}
