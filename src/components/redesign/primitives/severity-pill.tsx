import { cn } from "@/lib/utils";
import { normalizeSeverity, type SeverityKey } from "@/lib/redesign/severity";

const pillClass: Record<SeverityKey, string> = {
  info: "bg-severity-info-alpha text-severity-info",
  low: "bg-severity-low-alpha text-severity-low",
  medium: "bg-severity-medium-alpha text-severity-medium",
  high: "bg-severity-high-alpha text-severity-high",
  critical: "bg-severity-critical-alpha text-severity-critical",
};

export interface SeverityPillProps {
  severity: string;
  count?: number;
  className?: string;
}

export function SeverityPill({ severity, count, className }: SeverityPillProps) {
  const key = normalizeSeverity(severity);
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center gap-1 rounded-[4px] px-2 font-mono text-[11px] font-medium uppercase",
        pillClass[key],
        className
      )}
    >
      {key}
      {count != null && <span>{count}</span>}
    </span>
  );
}
