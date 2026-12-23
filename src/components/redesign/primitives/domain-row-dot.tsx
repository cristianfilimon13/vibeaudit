import { cn } from "@/lib/utils";

export type DomainRowDotGrade = "A" | "B" | "C" | "D" | "E" | "F" | null;

const GRADE_BG: Record<Exclude<DomainRowDotGrade, null>, string> = {
  A: "bg-grade-a",
  B: "bg-grade-b",
  C: "bg-grade-c",
  D: "bg-grade-d",
  E: "bg-grade-e",
  F: "bg-grade-f",
};

export function DomainRowDot({
  grade,
  className,
}: {
  grade: DomainRowDotGrade;
  className?: string;
}) {
  const normalized = grade
    ? (grade.charAt(0).toUpperCase() as Exclude<DomainRowDotGrade, null>)
    : null;
  const color = normalized && GRADE_BG[normalized] ? GRADE_BG[normalized] : "bg-ink-300";
  return (
    <span
      aria-hidden
      className={cn("inline-block h-2 w-2 shrink-0 rounded-full", color, className)}
    />
  );
}
