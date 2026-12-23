import { cn } from "@/lib/utils";

export interface CompareSummaryTileProps {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  className?: string;
}

/**
 * Summary tile for the compare-diff page header strip:
 * uppercase mono label, large display value, optional mono sub-context.
 */
export function CompareSummaryTile({
  label,
  value,
  sub,
  className,
}: CompareSummaryTileProps) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-[10px] border border-border bg-card px-4 py-[13px]",
        className
      )}
    >
      <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </span>
      <span className="flex items-center gap-2 text-[22px] font-semibold leading-none tracking-tight-2">
        {value}
      </span>
      {sub != null && (
        <span className="font-mono text-[11px] text-muted-foreground">{sub}</span>
      )}
    </div>
  );
}
