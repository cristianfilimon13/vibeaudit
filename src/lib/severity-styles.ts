export const SEVERITY_STYLES: Record<string, string> = {
  CRITICAL: "bg-severity-critical-alpha text-severity-critical dark:bg-severity-critical-alpha dark:text-severity-critical",
  HIGH: "bg-severity-high-alpha text-severity-high dark:bg-severity-high-alpha dark:text-severity-high",
  MEDIUM: "bg-severity-medium-alpha text-severity-medium dark:bg-severity-medium-alpha dark:text-severity-medium",
  LOW: "bg-severity-low-alpha text-severity-low dark:bg-severity-low-alpha dark:text-severity-low",
  INFO: "bg-severity-info-alpha text-severity-info dark:bg-severity-info-alpha dark:text-severity-info",
};

export const SEVERITY_ORDER = [
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW",
  "INFO",
] as const;
