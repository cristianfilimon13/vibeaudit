"use client";

import { AlertTriangle, Check, Loader2, Play } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useNow } from "@/hooks/use-now";
import {
  AUDIT_ONE_PHASES,
  type AuditOnePhase,
  type AuditOneProgress,
} from "@/lib/audit/audit-one-phases";
import { cn } from "@/lib/utils";

export type DomainAuditPhase = "running" | "empty" | "failed";

export interface DomainAuditStateProps {
  phase: DomainAuditPhase;
  domainLabel: string;
  error?: string | null;
  /** Starts the re-audit. Without it, the state shows no button. */
  onRetry?: () => void;
  retryDisabled?: boolean;
  /**
   * A single-domain re-audit's timer anchors and current phase. Null for a
   * run-all audit, which has no audit-one lock: it keeps the plain spinner.
   */
  progress?: AuditOneProgress | null;
  /** Engine time of the domain's current result, for the Auditing estimate. */
  lastDurationMs?: number | null;
}

const PHASE_LABELS: Record<AuditOnePhase, string> = {
  preparing: "Preparing code",
  auditing: "Auditing",
  checking: "Checking findings",
  matching: "Matching findings",
  scoring: "Scoring",
};

type StepState = "done" | "active" | "pending";

const STEP_STATE_TEXT: Record<StepState, string> = {
  done: ", done",
  active: ", in progress",
  pending: ", pending",
};

/**
 * The three non-results states of a domain page: an audit is running, the
 * domain has no result yet (and nothing is running), or the last individual
 * audit failed. Pure presentation — no fetch, no polling; the only state is the
 * 1 s clock of the re-audit timer. It borrows the visual language of
 * `RunPhaseProgress` (amber spinner, check marks, aria-live label).
 *
 * A single-domain re-audit gets a timer and its steps from the audit-one
 * lock (`progress`). A run-all audit has no such signal, so it stays a single
 * indeterminate indicator: steps there would be fake.
 */
export function DomainAuditState({
  phase,
  domainLabel,
  error,
  onRetry,
  retryDisabled = false,
  progress = null,
  lastDurationMs = null,
}: DomainAuditStateProps) {
  if (phase === "running" && progress) {
    return (
      <ReauditProgress
        domainLabel={domainLabel}
        progress={progress}
        lastDurationMs={lastDurationMs}
      />
    );
  }

  if (phase === "running") {
    return (
      <Shell>
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        </span>
        <p
          aria-live="polite"
          className="text-sm font-medium text-ink-700 dark:text-ink-200"
        >
          Auditing {domainLabel}…
        </p>
        <p className="text-xs text-muted-foreground">
          This usually takes a couple of minutes. Results appear here when it&apos;s done.
        </p>
      </Shell>
    );
  }

  if (phase === "failed") {
    return (
      <Shell>
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-red-500/15 text-red-600 dark:text-red-300">
          <AlertTriangle className="h-4 w-4" aria-hidden />
        </span>
        <p className="text-sm font-medium text-red-700 dark:text-red-300">
          Audit failed for {domainLabel}
        </p>
        {error && (
          <p className="max-w-md whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
            {error}
          </p>
        )}
        {onRetry && <RetryButton onRetry={onRetry} disabled={retryDisabled} />}
      </Shell>
    );
  }

  // empty
  return (
    <Shell>
      <p className="text-sm font-medium text-foreground">
        This domain hasn&apos;t been audited in this run.
      </p>
      {onRetry && (
        <>
          <p className="text-xs text-muted-foreground">
            Run an audit on {domainLabel} to see its grade and findings.
          </p>
          <RetryButton onRetry={onRetry} disabled={retryDisabled} />
        </>
      )}
    </Shell>
  );
}

function ReauditProgress({
  domainLabel,
  progress,
  lastDurationMs,
}: {
  domainLabel: string;
  progress: AuditOneProgress;
  lastDurationMs: number | null;
}) {
  const now = useNow();
  const currentIndex = progress.phase ? AUDIT_ONE_PHASES.indexOf(progress.phase) : -1;
  const phaseElapsedMs =
    progress.phaseStartedAtMs === null ? 0 : now - progress.phaseStartedAtMs;
  // durationMs is the engine call only, so the estimate sits on the Auditing
  // step, never on the total timer.
  const estimateMs = lastDurationMs && lastDurationMs > 0 ? lastDurationMs : null;

  return (
    <Shell>
      <span className="flex h-9 w-9 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
      </span>
      <p
        aria-live="polite"
        className="text-sm font-medium text-ink-700 dark:text-ink-200"
      >
        Auditing {domainLabel}…
      </p>
      <p className="font-mono text-xs tabular-nums text-muted-foreground">
        <span className="sr-only">Elapsed time: </span>
        <span>{formatElapsed(now - progress.startedAtMs)}</span>
      </p>
      {progress.phase === null && (
        <p className="text-xs text-muted-foreground">Waiting for a free worker…</p>
      )}
      <ol
        aria-label="Re-audit steps"
        className="mt-2 flex w-full max-w-xs flex-col gap-2 text-left"
      >
        {AUDIT_ONE_PHASES.map((key, index) => {
          const state: StepState =
            index < currentIndex ? "done" : index === currentIndex ? "active" : "pending";
          const overEstimate =
            estimateMs !== null && state === "active" && phaseElapsedMs > estimateMs;
          const hint =
            key === "auditing" && estimateMs !== null && state !== "done"
              ? overEstimate
                ? `taking longer than last time (${formatEstimate(estimateMs)})`
                : `last time ${formatEstimate(estimateMs)}`
              : null;
          return (
            <li key={key} data-state={state} className="flex items-center gap-2">
              <StepIcon state={state} />
              <span
                className={cn(
                  "text-xs font-medium",
                  state === "done" && "text-emerald-700 dark:text-emerald-300",
                  state === "active" && "text-amber-700 dark:text-amber-300",
                  state === "pending" && "text-ink-500 dark:text-ink-400"
                )}
              >
                {PHASE_LABELS[key]}
              </span>
              <span className="sr-only">{STEP_STATE_TEXT[state]}</span>
              {hint && (
                <span
                  className={cn(
                    "ml-auto font-mono text-[11px]",
                    overEstimate
                      ? "text-amber-700 dark:text-amber-300"
                      : "text-muted-foreground"
                  )}
                >
                  {hint}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      <p className="sr-only" aria-live="polite">
        {progress.phase
          ? `Step ${currentIndex + 1} of ${AUDIT_ONE_PHASES.length}: ${PHASE_LABELS[progress.phase]}`
          : ""}
      </p>
      <p className="text-xs text-muted-foreground">
        Results appear here when it&apos;s done.
      </p>
    </Shell>
  );
}

function StepIcon({ state }: { state: StepState }) {
  if (state === "done") {
    return (
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-300">
        <Check className="h-3 w-3" aria-hidden />
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
      </span>
    );
  }
  return (
    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-ink-300 text-ink-400 dark:border-ink-700 dark:text-ink-500">
      <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
    </span>
  );
}

/** `m:ss`, or `h:mm:ss` past the first hour. */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

function formatEstimate(ms: number): string {
  return `~${Math.max(1, Math.round(ms / 60_000))} min`;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2 rounded-[16px] border bg-card px-6 py-16 text-center"
      )}
    >
      {children}
    </div>
  );
}

function RetryButton({
  onRetry,
  disabled,
}: {
  onRetry: () => void;
  disabled: boolean;
}) {
  return (
    <Button className="mt-2" onClick={onRetry} disabled={disabled}>
      <Play className="mr-2 h-4 w-4" />
      Re-audit domain
    </Button>
  );
}
