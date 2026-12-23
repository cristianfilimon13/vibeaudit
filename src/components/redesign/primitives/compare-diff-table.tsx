import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { DomainOutcome } from "@/lib/audit/coverage-message";
import { cn } from "@/lib/utils";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { SevList, type SevListCounts } from "@/components/redesign/primitives/sev-list";

export interface CompareDiffRow {
  domain: string;
  label: string;
  gradeA: string | null;
  gradeB: string | null;
  /** Why a side has no grade. Null: the domain was not in that run. */
  outcomeA: DomainOutcome | null;
  outcomeB: DomainOutcome | null;
  /** Letter-grade rank delta (positive = improvement). Null when it cannot be compared. */
  delta: number | null;
  findingsA: number | null;
  findingsB: number | null;
  newCount: number | null;
  resolvedCount: number | null;
  sevA?: SevListCounts;
  sevB?: SevListCounts;
  href?: string;
}

export interface CompareDiffTableProps {
  rows: CompareDiffRow[];
  /** Header labels for the two run columns (e.g. "#abc12" / "#def34"). */
  runALabel: string;
  runBLabel: string;
  mixedGradingModel?: boolean;
  className?: string;
}

const GRID_COLS =
  "grid-cols-[1.5fr_110px_110px_70px_80px_60px_70px_24px]";

export function CompareDiffTable({
  rows,
  runALabel,
  runBLabel,
  mixedGradingModel = false,
  className,
}: CompareDiffTableProps) {
  return (
    <div className={className}>
      {mixedGradingModel ? (
        <div className="border-b border-border px-[18px] py-[10px] text-sm text-muted-foreground">
          The grading scale changed between these runs, so deltas are hidden.
        </div>
      ) : null}
      {/* Header row */}
      <div
        className={cn(
          "grid gap-3 border-b border-border px-[18px] py-[10px] font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground",
          GRID_COLS
        )}
      >
        <span>Domain</span>
        <span>{runBLabel}</span>
        <span>{runALabel}</span>
        <span>Δ</span>
        <span>Findings</span>
        <span>New</span>
        <span>Resolved</span>
        <span aria-hidden />
      </div>

      {rows.map((row, index) => {
        const fDelta =
          !mixedGradingModel && row.findingsA != null && row.findingsB != null
            ? row.findingsA - row.findingsB
            : null;
        const tintClass =
          mixedGradingModel || row.delta === null
            ? ""
            : row.delta > 0
            ? "bg-grade-a/[0.05]"
            : row.delta < 0
              ? "bg-severity-critical/[0.05]"
              : "";

        const cellBase = "flex flex-col gap-[6px]";
        const body = (
          <div
            className={cn(
              "grid items-start gap-3 px-[18px] py-[14px] transition-colors",
              GRID_COLS,
              index !== 0 && "border-t border-border/60",
              tintClass,
              row.href && "cursor-pointer hover:bg-muted/40"
            )}
          >
            <span className="pt-0.5 text-[13px] font-medium text-foreground">
              {row.label}
            </span>

            <div className={cellBase}>
              <RunGrade grade={row.gradeB} outcome={row.outcomeB} />
              {row.sevB && <SevList counts={row.sevB} />}
            </div>

            <div className={cellBase}>
              <RunGrade grade={row.gradeA} outcome={row.outcomeA} />
              {row.sevA && <SevList counts={row.sevA} />}
            </div>

            <div className="pt-1">
              {mixedGradingModel || row.delta === null ? (
                <span className="font-mono text-[12px] text-muted-foreground">
                  <span aria-hidden>—</span>
                  <span className="sr-only">No delta</span>
                </span>
              ) : (
                <Delta value={row.delta} />
              )}
            </div>

            <span className="flex items-baseline gap-1.5 pt-1 font-mono text-[12px] font-semibold tabular-nums text-foreground">
              {row.findingsA ?? "—"}
              {fDelta != null && (
                <span
                  className={cn(
                    "text-[10px] font-medium",
                    fDelta < 0
                      ? "text-grade-a"
                      : fDelta > 0
                        ? "text-severity-critical"
                        : "text-muted-foreground"
                  )}
                >
                  {fDelta === 0 ? "±0" : fDelta > 0 ? `+${fDelta}` : fDelta}
                </span>
              )}
            </span>

            <span
              className={cn(
                "pt-1 font-mono text-[12px] tabular-nums",
                row.newCount != null && row.newCount > 0
                  ? "font-semibold text-severity-critical"
                  : "text-muted-foreground"
              )}
            >
              {row.newCount != null && row.newCount > 0
                ? `+${row.newCount}`
                : "—"}
            </span>

            <span
              className={cn(
                "pt-1 font-mono text-[12px] tabular-nums",
                row.resolvedCount != null && row.resolvedCount > 0
                  ? "font-semibold text-grade-a"
                  : "text-muted-foreground"
              )}
            >
              {row.resolvedCount != null && row.resolvedCount > 0
                ? row.resolvedCount
                : "—"}
            </span>

            <span className="pt-1 text-muted-foreground">
              <ChevronRight className="h-3 w-3" />
            </span>
          </div>
        );

        return row.href ? (
          <Link key={row.domain} href={row.href} className="block">
            {body}
          </Link>
        ) : (
          <div key={row.domain}>{body}</div>
        );
      })}
    </div>
  );
}

/** The grade of one run, or the reason the run has none for this domain. */
function RunGrade({ grade, outcome }: { grade: string | null; outcome: DomainOutcome | null }) {
  if (grade !== null) return <GradePill grade={grade} size="sm" />;
  return outcome === null ? (
    <span className="pt-0.5 text-[12px] text-muted-foreground">Not in this run</span>
  ) : (
    <span className="pt-0.5 text-[12px] font-medium text-amber-700 dark:text-amber-300">
      Not audited
    </span>
  );
}

function Delta({ value }: { value: number }) {
  if (value === 0) {
    return (
      <span className="font-mono text-[12px] text-muted-foreground">±0</span>
    );
  }
  const positive = value > 0;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 font-mono text-[12px] font-semibold tabular-nums",
        positive ? "text-grade-a" : "text-severity-critical"
      )}
    >
      <span aria-hidden>{positive ? "▲" : "▼"}</span>
      {positive ? `+${value}` : value}
    </span>
  );
}
