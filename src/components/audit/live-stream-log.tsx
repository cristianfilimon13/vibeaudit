import { cn } from "@/lib/utils";

export interface LiveStreamFinding {
  id: string;
  severity: string;
  source: "LLM" | "STATIC_ANALYZER";
  title: string;
  filePath: string | null;
  lineNumber: number | null;
  createdAt?: string | null;
  domain?: string | null;
}

interface LiveStreamLogProps {
  findings: LiveStreamFinding[];
  className?: string;
}

const SEV_LABEL: Record<string, string> = {
  CRITICAL: "CRIT",
  HIGH: "HIGH",
  MEDIUM: "MED",
  LOW: "LOW",
  INFO: "INFO",
};

const SEV_COLOR: Record<string, string> = {
  CRITICAL: "text-severity-critical",
  HIGH: "text-severity-high",
  MEDIUM: "text-severity-medium",
  LOW: "text-severity-low",
  INFO: "text-severity-info",
};

function formatTime(value: string | null | undefined): string {
  if (!value) return "--:--:--";
  try {
    const d = new Date(value);
    return d.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return "--:--:--";
  }
}

function shortDomain(domain: string | null | undefined): string {
  if (!domain) return "—";
  const map: Record<string, string> = {
    ARCHITECTURE: "arch",
    SECURITY: "sec",
    CODE_QUALITY: "qual",
    PERFORMANCE: "perf",
    SCALABILITY: "scal",
    ERROR_HANDLING: "err",
    TESTING: "test",
    DEVOPS: "ops",
    DEPENDENCIES: "deps",
    BUSINESS_RULES: "biz",
    API_DOCUMENTATION: "api",
    ACCESSIBILITY: "a11y",
    DATA_MANAGEMENT: "data",
    INTEGRATIONS: "intg",
    LOGGING: "log",
    SYSTEM_GUIDE: "sys",
  };
  return map[domain] ?? domain.slice(0, 4).toLowerCase();
}

/**
 * Live-stream log: 4-col mono grid (time · severity · domain · message).
 * Replaces the card-based finding list while a run is in live mode.
 */
export function LiveStreamLog({ findings, className }: LiveStreamLogProps) {
  if (findings.length === 0) {
    return (
      <p className="rounded-lg border border-dashed p-6 font-mono text-xs text-muted-foreground">
        Waiting for findings…
      </p>
    );
  }

  return (
    <div className={cn("flex flex-col gap-0.5", className)}>
      {findings.map((f) => (
        <div
          key={f.id}
          className="grid grid-cols-[68px_44px_40px_1fr] items-baseline gap-[10px] font-mono text-[11.5px] leading-[1.7] text-ink-800 dark:text-ink-200"
        >
          <span className="text-ink-500">{formatTime(f.createdAt)}</span>
          <span
            className={cn(
              "text-[10px] font-semibold",
              SEV_COLOR[f.severity] ?? "text-ink-500"
            )}
          >
            {SEV_LABEL[f.severity] ?? f.severity.slice(0, 4)}
          </span>
          <span className="text-[10px] text-ink-500 dark:text-ink-400">
            {shortDomain(f.domain)}
          </span>
          <span className="truncate">
            {f.title}
            {f.filePath ? (
              <span className="ml-2 text-ink-500">
                {f.filePath}
                {f.lineNumber ? `:${f.lineNumber}` : ""}
              </span>
            ) : null}
          </span>
        </div>
      ))}
      <div className="mt-1 font-mono text-[11.5px] text-amber-400">▍</div>
    </div>
  );
}
