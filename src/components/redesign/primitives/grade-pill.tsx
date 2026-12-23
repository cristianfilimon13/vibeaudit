import { cn } from "@/lib/utils";
import type { Grade } from "@/lib/redesign/tokens";

// Each letter keeps 4.5:1 on its fill (grade-pill-contrast.test.tsx): dark ink
// on the light fills, light ink on the red of E and F.
const gradeClass: Record<Grade, string> = {
  A: "bg-grade-a text-ink-1000",
  B: "bg-grade-b text-ink-1000",
  C: "bg-grade-c text-ink-1000",
  D: "bg-grade-d text-ink-1000",
  E: "bg-grade-e text-ink-0",
  F: "bg-grade-f text-ink-0",
};

const unknownClass = "bg-ink-300 text-ink-700 dark:bg-ink-700 dark:text-ink-300";

export const gradePillSizes = {
  sm: "h-6 w-6 text-xs",
  md: "h-8 w-8 text-sm",
  lg: "h-12 w-12 text-xl",
  xl: "h-24 w-24 text-5xl",
} as const;

// EffortBadge takes the same box and radius, so the two sit as a pair.
export const gradePillRadius = {
  sm: "rounded-[5px]",
  md: "rounded-[7px]",
  lg: "rounded-[11px]",
  xl: "rounded-[21px]",
} as const;

export interface GradePillProps {
  grade: string | null | undefined;
  size?: keyof typeof gradePillSizes;
  className?: string;
}

export function GradePill({ grade, size = "md", className }: GradePillProps) {
  const letter = grade?.[0]?.toUpperCase();
  const isKnown = letter !== undefined && letter in gradeClass;
  const dataGrade = isKnown ? (letter as Grade) : "unknown";
  const label = isKnown ? letter : "—";

  return (
    // `role="img"` so the name is reliable: a plain span may drop `aria-label`.
    <span
      role="img"
      aria-label={isKnown ? `Grade ${letter}` : "Grade unknown"}
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-mono font-semibold leading-none",
        isKnown ? gradeClass[letter as Grade] : unknownClass,
        gradePillSizes[size],
        gradePillRadius[size],
        className
      )}
      data-grade={dataGrade}
    >
      {label}
    </span>
  );
}
