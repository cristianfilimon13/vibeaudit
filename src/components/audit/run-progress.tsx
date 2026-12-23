import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const statusStyles: Record<string, string> = {
  PENDING: "border border-ink-200 bg-ink-100 text-ink-700 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-200",
  RUNNING: "border border-amber-400 bg-amber-100 text-amber-700 dark:border-amber-400 dark:bg-amber-400/15 dark:text-amber-300",
  PARSING: "border border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
  COMPLETED: "border border-severity-low/30 bg-severity-low-alpha text-grade-a dark:border-severity-low/40",
  FAILED: "border border-severity-critical/30 bg-severity-critical-alpha text-grade-f dark:border-severity-critical/40",
};

interface RunProgressProps {
  status: string;
  currentPhase?: number | null;
  completedDomains?: string[];
  failedDomains?: string[];
  /**
   * The run's own plan (`AuditRun.phasePlan`): `currentPhase` indexes it. A run
   * without one shows the badge only, because any other phase list can group
   * the domains differently from the phases the run walked.
   */
  phases?: string[][] | null;
}

export function RunProgress({
  status,
  currentPhase,
  completedDomains = [],
  failedDomains = [],
  phases,
}: RunProgressProps) {
  const AUDIT_PHASES = phases?.length ? phases : null;
  const isActive = ["PENDING", "RUNNING", "PARSING"].includes(status);

  const badge = (
    <Badge variant="secondary" className={cn(statusStyles[status] || "", isActive && "animate-pulse")}>
      {status === "RUNNING" && currentPhase && AUDIT_PHASES
        ? `RUNNING — Phase ${currentPhase}/${AUDIT_PHASES.length}`
        : status}
    </Badge>
  );

  // No plan or no phase reached yet → just the badge.
  if (!currentPhase || !AUDIT_PHASES) return badge;

  const completedSet = new Set(completedDomains);
  const failedSet = new Set(failedDomains);
  const activePhaseDomains = new Set(AUDIT_PHASES[currentPhase - 1] ?? []);

  return (
    <div className="space-y-2">
      {badge}
      <div className="space-y-1">
        {AUDIT_PHASES.map((phaseDomains, idx) => {
          const phaseNum = idx + 1;
          const isPastPhase = phaseNum < currentPhase;
          const isCurrentPhase = phaseNum === currentPhase;

          return (
            <div key={phaseNum} className="flex items-center gap-1 flex-wrap">
              <span className="text-xs text-muted-foreground w-14 shrink-0">
                Phase {phaseNum}
              </span>
              {phaseDomains.map((domain) => {
                const done = completedSet.has(domain);
                const failed = failedSet.has(domain);
                const active = isCurrentPhase && activePhaseDomains.has(domain) && !done && !failed;
                const pending = !done && !failed && !active && !isPastPhase;
                const statusLabel = done
                  ? "done"
                  : failed
                    ? "failed"
                    : active
                      ? "running"
                      : "pending";

                return (
                  <span
                    key={domain}
                    className={cn(
                      "inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-xs font-medium",
                      done && "bg-severity-low-alpha text-grade-a",
                      failed && "bg-severity-critical-alpha text-grade-f",
                      active && "bg-amber-100 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
                      pending && "bg-muted text-muted-foreground"
                    )}
                    title={domain}
                  >
                    <span aria-hidden="true">
                      {done ? "✓" : failed ? "✗" : active ? "◷" : "○"}
                    </span>
                    <span className="sr-only">{statusLabel}</span>
                    <span className="hidden sm:inline ml-0.5">
                      {domain.replace(/_/g, " ").toLowerCase()}
                    </span>
                  </span>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
