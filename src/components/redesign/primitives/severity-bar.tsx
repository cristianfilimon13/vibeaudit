import { cn } from "@/lib/utils";
import {
  infoCount,
  severityCellsNoInfo,
  type SeverityCounts,
} from "@/lib/redesign/severity";

const colorClass = {
  info: "bg-severity-info",
  low: "bg-severity-low",
  medium: "bg-severity-medium",
  high: "bg-severity-high",
  critical: "bg-severity-critical",
} as const;

export function formatFindingCount(count: number, label: string) {
  const suffix = count === 1 ? "" : "s";
  return `${count} ${label.toLowerCase()} finding${suffix}`;
}

export interface BigSeverityBarProps {
  counts?: SeverityCounts;
  height?: 11 | 16;
  showLegend?: boolean;
  className?: string;
}

export function BigSeverityBar({
  counts,
  height = 11,
  showLegend = false,
  className,
}: BigSeverityBarProps) {
  const cells = severityCellsNoInfo(counts);
  const total = cells.reduce((sum, cell) => sum + cell.count, 0);
  const visibleCells = cells.filter((cell) => cell.count > 0);
  const info = infoCount(counts);
  const summaryParts = [
    ...visibleCells.map((cell) => formatFindingCount(cell.count, cell.label)),
    ...(info > 0 ? [formatFindingCount(info, "info")] : []),
  ];
  const summary = summaryParts.length > 0 ? summaryParts.join(", ") : "No findings";

  return (
    <div className={cn("space-y-2", className)}>
      <span className="sr-only">{summary}</span>
      <div className="flex items-center gap-2">
        <div
          className={cn(
            "flex w-full gap-0.5 overflow-hidden rounded-[3px] bg-ink-900 dark:bg-ink-900",
            height === 11 ? "h-[11px]" : "h-4"
          )}
          data-testid="severity-bar"
        >
          {total === 0 ? (
            <div className="h-full w-full bg-ink-300/70 dark:bg-ink-700" />
          ) : (
            visibleCells.map((cell) => (
              <div
                key={cell.severity}
                className={cn("h-full min-w-[2px]", colorClass[cell.severity])}
                style={{ width: `${cell.percentage}%` }}
                title={`${cell.label}: ${cell.count}`}
                data-severity={cell.severity}
              />
            ))
          )}
        </div>
        {info > 0 ? (
          <span
            className="inline-flex shrink-0 items-center rounded-full border border-severity-info/30 bg-severity-info/10 px-2 py-0.5 font-mono text-[10px] font-medium leading-none text-severity-info"
            data-testid="severity-info-chip"
          >
            {info} info
          </span>
        ) : null}
      </div>
      {showLegend && (
        <div className="grid grid-cols-4 gap-1 font-mono text-[10px] text-muted-foreground">
          {cells.map((cell) => (
            <div key={cell.severity} className="min-w-0">
              <div className="flex items-center gap-1">
                <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", colorClass[cell.severity])} />
                <span className="truncate uppercase tracking-[0.06em]">{cell.label}</span>
              </div>
              <div className="mt-1 text-base font-semibold leading-none text-foreground">
                {cell.count}
              </div>
              <div className="mt-0.5 text-muted-foreground">{Math.round(cell.percentage)}%</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
