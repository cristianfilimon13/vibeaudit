import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const gradeStyles: Record<string, string> = {
  A: "bg-grade-a text-white border-grade-a",
  B: "bg-grade-b text-white border-grade-b",
  C: "bg-grade-c text-ink-1000 border-grade-c",
  D: "bg-grade-d text-ink-1000 border-grade-d",
  E: "bg-grade-e text-ink-1000 border-grade-e",
  F: "bg-grade-f text-ink-1000 border-grade-f",
};

interface DomainGradeProps {
  grade: string | null;
  size?: "sm" | "lg" | "xl";
}

export function DomainGrade({ grade, size = "sm" }: DomainGradeProps) {
  if (!grade) {
    return (
      <span className="text-muted-foreground/30 text-lg font-bold">--</span>
    );
  }

  return (
    <Badge
      variant="secondary"
      className={cn(
        "inline-flex aspect-square min-w-7 items-center justify-center rounded-md border px-0 font-semibold tracking-[-0.02em] shadow-none",
        gradeStyles[grade[0]] || "",
        size === "sm" && "h-7 text-sm",
        size === "lg" && "h-10 text-lg",
        size === "xl" && "h-20 rounded-xl text-5xl"
      )}
    >
      {size === "xl" ? grade[0] : grade}
    </Badge>
  );
}
