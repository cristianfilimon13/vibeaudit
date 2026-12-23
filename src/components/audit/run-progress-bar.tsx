import { cn } from "@/lib/utils";

interface RunProgressBarProps {
  percent: number;
  /** The accessible name: a progress bar with no name reads as "progress bar, 40%". */
  label: string;
  className?: string;
}

/**
 * 5px thin progress bar with amber fill (live audit visual).
 * bg track uses ink-200 / ink-800; fill uses amber-500.
 */
export function RunProgressBar({ percent, label, className }: RunProgressBarProps) {
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <div
      className={cn(
        "h-[5px] w-full overflow-hidden rounded-[3px] bg-ink-200 dark:bg-ink-800",
        className
      )}
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className="h-full rounded-[3px] bg-amber-500 transition-[width] duration-500"
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}
