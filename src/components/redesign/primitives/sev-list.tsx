import { cn } from "@/lib/utils";

export interface SevListCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface SevListProps {
  counts: SevListCounts;
  className?: string;
}

const items: Array<{ key: keyof SevListCounts; dotClass: string }> = [
  { key: "critical", dotClass: "text-severity-critical" },
  { key: "high", dotClass: "text-severity-high" },
  { key: "medium", dotClass: "text-severity-medium" },
  { key: "low", dotClass: "text-severity-low" },
];

/**
 * Inline 4-column severity breakdown with colored dots and counts.
 * Used in compare diff tables, run cards, etc.
 */
export function SevList({ counts, className }: SevListProps) {
  const info = counts.info ?? 0;

  return (
    <div
      className={cn(
        "flex items-center gap-2 font-mono text-[10px] leading-none text-muted-foreground",
        className
      )}
    >
      {items.map(({ key, dotClass }) => {
        const count = counts[key] ?? 0;
        return (
          <span
            key={key}
            className={cn(
              "inline-flex items-center gap-1 tabular-nums",
              count === 0 && "opacity-40"
            )}
          >
            <span className={cn("text-[12px] leading-none", dotClass)} aria-hidden>
              •
            </span>
            <span>{count}</span>
          </span>
        );
      })}
      {info > 0 ? (
        <span className="inline-flex items-center rounded-full border border-severity-info/30 bg-severity-info/10 px-1.5 py-0.5 text-severity-info">
          {info} info
        </span>
      ) : null}
    </div>
  );
}
