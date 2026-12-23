import { cn } from "@/lib/utils";

/**
 * Explain the surprise: the filter chips count the Active rows only (the
 * grade-bearing set, like the severity mix), but a severity filter also shows
 * the matching rows of the other sections. Without this note, a "Critical (0)"
 * chip sits above a fixed critical finding. Show it only when such rows exist.
 */
export function ChipCountsNote({ className }: { className?: string }) {
  return (
    <p className={cn("text-[12.5px] text-muted-foreground", className)}>
      The counts cover the Active findings. A filter also shows the matching findings in the
      Accepted risk, False positive and Resolved / Fixed sections.
    </p>
  );
}
