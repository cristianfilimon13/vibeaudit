import type { CleanupEffort } from "@/lib/findings/grade";
import { cn } from "@/lib/utils";
import { gradePillRadius, gradePillSizes } from "@/components/redesign/primitives/grade-pill";

// The one explanation of the letter. `cleanupEffort` in `src/lib/findings/grade.ts`
// weights CRITICAL 8, HIGH 5, MEDIUM 2, LOW 1 and INFO 0.
export const EFFORT_HELP_TEXT =
  "Cleanup effort, from XS to XL: how much work the graded findings need. Critical and high findings weigh the most.";

const effortClass: Record<CleanupEffort, string> = {
  XS: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  S: "border-lime-500/30 bg-lime-500/10 text-lime-700 dark:text-lime-300",
  M: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  L: "border-orange-500/30 bg-orange-500/10 text-orange-700 dark:text-orange-300",
  XL: "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
};

const unknownClass =
  "border-ink-300 bg-ink-100 text-ink-600 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-300";

// The box comes from `gradePillSizes`; only the text is smaller, so "XS" and
// "XL" fit the 24px box.
const textBySize = {
  sm: "text-[11px]",
  md: "text-[13px]",
  lg: "text-lg",
  xl: "text-4xl",
} as const;

export interface EffortBadgeProps {
  effort: CleanupEffort | null;
  size?: keyof typeof gradePillSizes;
  className?: string;
}

export function EffortBadge({
  effort,
  size = "md",
  className,
}: EffortBadgeProps) {
  return (
    // `role="img"` so the name is reliable: a plain span may drop `aria-label`.
    <span
      role="img"
      aria-label={effort ? `Cleanup effort ${effort}` : "Cleanup effort unknown"}
      className={cn(
        "inline-flex shrink-0 items-center justify-center border font-mono font-semibold leading-none",
        effort ? effortClass[effort] : unknownClass,
        gradePillSizes[size],
        gradePillRadius[size],
        textBySize[size],
        className
      )}
      data-effort={effort ?? "unknown"}
    >
      {effort ?? "—"}
    </span>
  );
}
