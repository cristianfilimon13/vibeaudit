import { cn } from "@/lib/utils";
import {
  infoCount,
  severityCellsNoInfo,
  type SeverityCounts,
  type SeverityKey,
} from "@/lib/redesign/severity";
import {
  INFO_HATCH_STYLE,
  severityBgClass,
  severityShortLabel,
} from "@/components/redesign/primitives/severity-breakdown";
import { formatFindingCount } from "@/components/redesign/primitives/severity-bar";

// The table form of breakdown B. Every row bar shares one scale, so a row
// with half the graded findings of the longest row has a bar half as long.

export interface SeverityMixColumn {
  severity: SeverityKey;
  short: string;
  label: string;
  /** Crit and High counts are semibold. */
  strong: boolean;
}

export const severityMixColumns: readonly SeverityMixColumn[] = [
  { severity: "critical", short: severityShortLabel.critical, label: "Critical", strong: true },
  { severity: "high", short: severityShortLabel.high, label: "High", strong: true },
  { severity: "medium", short: severityShortLabel.medium, label: "Medium", strong: false },
  { severity: "low", short: severityShortLabel.low, label: "Low", strong: false },
  { severity: "info", short: severityShortLabel.info, label: "Info · not graded", strong: false },
];

export function SeverityMixBar({
  counts,
  max,
  className,
}: {
  counts?: SeverityCounts;
  /** The largest graded count in the table. */
  max: number;
  className?: string;
}) {
  const present = severityCellsNoInfo(counts).filter((cell) => cell.count > 0);
  const graded = present.reduce((sum, cell) => sum + cell.count, 0);

  if (graded === 0) {
    const info = infoCount(counts);
    return (
      <span className={cn("whitespace-nowrap font-mono text-[11px] text-muted-foreground", className)}>
        {info > 0 ? `${info} info only` : "No findings"}
      </span>
    );
  }

  const info = infoCount(counts);
  // The bar paints the graded findings only. The sentence adds info, like the
  // sentence of BigSeverityBar, so a table that hides its count columns when
  // narrow loses nothing for a screen reader.
  const summary = [
    ...present.map((cell) => formatFindingCount(cell.count, cell.label)),
    ...(info > 0 ? [formatFindingCount(info, "info")] : []),
  ].join(", ");
  const width = max > 0 ? Math.min(100, (graded / max) * 100) : 100;
  // Each segment keeps 3px and each gap 2px, so a tiny row paints wider than
  // its share. The fill takes that floor and the total follows it in flow,
  // so the total never sits on the bar.
  const minPainted = present.length * 3 + (present.length - 1) * 2;

  return (
    <div className={cn("pr-[34px]", className)}>
      <span className="sr-only">{summary}</span>
      <div className="flex h-2.5 items-center">
        <div
          className="flex h-full shrink-0 gap-0.5"
          style={{ width: `${width}%`, minWidth: `${minPainted}px` }}
          data-testid="severity-mix-fill"
        >
          {present.map((cell, index) => (
            <span
              key={cell.severity}
              className={cn(
                "block h-full min-w-[3px] rounded-[2px]",
                severityBgClass[cell.severity],
                index === 0 && "rounded-l-[3px]",
                index === present.length - 1 && "rounded-r-[3px]"
              )}
              style={{ flexGrow: cell.count, flexBasis: 0 }}
              title={`${cell.label}: ${cell.count}`}
              aria-hidden="true"
              data-severity={cell.severity}
            />
          ))}
        </div>
        <span
          className="ml-2 whitespace-nowrap font-mono text-[12.5px] font-semibold leading-none tabular-nums"
          data-testid="severity-mix-total"
        >
          {graded}
        </span>
      </div>
    </div>
  );
}

/** The header of a count column: the severity dot and the short label. */
export function SeverityMixHeader({ column }: { column: SeverityMixColumn }) {
  return (
    <span className="inline-flex items-center gap-1" title={column.label}>
      <span
        aria-hidden="true"
        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", severityBgClass[column.severity])}
      />
      {column.short}
    </span>
  );
}

/** The content of a count cell. A 0 shows as a muted "·". */
export function SeverityMixCount({ count, strong = false }: { count: number; strong?: boolean }) {
  if (count === 0) {
    return (
      <>
        <span aria-hidden="true" className="text-muted-foreground/55">
          ·
        </span>
        <span className="sr-only">0</span>
      </>
    );
  }
  return <span className={cn("tabular-nums", strong && "font-semibold")}>{count}</span>;
}

/** Explains the two surprises of the table: the shared scale and info outside the bar. */
export function SeverityMixFooter({ max, className }: { max: number; className?: string }) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border px-1 pt-3 text-xs text-muted-foreground",
        className
      )}
    >
      {max > 0 && (
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="inline-block h-1.5 w-[22px] rounded-[2px] bg-muted-foreground/60" />
          Bars share one scale: the longest is {max} graded {max === 1 ? "finding" : "findings"}.
        </span>
      )}
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="inline-block h-1.5 w-3.5 rounded-[2px]" style={INFO_HATCH_STYLE} />
        Info findings don&apos;t count toward the grade.
      </span>
    </div>
  );
}
