import { cn } from "@/lib/utils";

interface SpinningDomainIndicatorProps {
  className?: string;
}

/**
 * Active-domain spinner used in the live-audit sidebar.
 * Renders a 14x14 amber ring with a transparent top segment.
 */
export function SpinningDomainIndicator({ className }: SpinningDomainIndicatorProps) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-amber-500 border-t-transparent",
        className
      )}
    />
  );
}
