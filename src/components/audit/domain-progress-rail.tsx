import { AlertTriangle, Check } from "lucide-react";

import { SpinningDomainIndicator } from "@/components/audit/spinning-domain-indicator";
import { notAuditedReason } from "@/lib/audit/coverage-message";
import { DOMAIN_META } from "@/lib/domain-labels";
import { cn } from "@/lib/utils";

export type DomainProgressState = "pending" | "active" | "done" | "failed";

/** Which part of the run the rows describe: tailoring the prompts, or the audit itself. */
export type DomainProgressPhase = "prompts" | "audit";

export interface DomainProgressRow {
  domain: string;
  label: string;
  state: DomainProgressState;
  /** Why a failed domain of the audit has no result to show. */
  reason?: string;
}

/** Per-domain prompt generation state, as GET /api/runs/[id] returns it. */
export interface PromptProgress {
  /** Domains whose tailored prompt was saved during this run. */
  doneDomains: string[];
  /** Domains the generator finished without saving them. */
  failedDomains: string[];
  /** The domain the generator started last; null when unknown or finished. */
  currentDomain: string | null;
}

interface AuditResultLike {
  domainFailed: boolean;
  /** The public failure text; null when the run stored none. */
  failureReason?: string | null;
  grade: string | null;
  auditPrompt: { domain: string };
}

function labelFor(domain: string): string {
  return DOMAIN_META[domain]?.label ?? domain;
}

/** One row per domain: the rows are keyed by domain. */
function unique(domains: string[]): string[] {
  return [...new Set(domains)];
}

/**
 * Rows for the PREPARING_PROMPTS phase. `domains` is in the generator's order,
 * and the generator starts the domains in that order, so every domain up to
 * `currentDomain` has started.
 * - A saved domain is done, even when the job still names it.
 * - A domain the generator finished without saving it is failed.
 * - The current domain, and an earlier unsaved domain that can still run (an
 *   API engine runs several at once), are active.
 * - The domains after the current one wait.
 */
export function buildPromptProgressRows(
  domains: string[],
  progress: PromptProgress
): DomainProgressRow[] {
  const ordered = unique(domains);
  const done = new Set(progress.doneDomains);
  const failed = new Set(progress.failedDomains);
  const currentIndex =
    progress.currentDomain === null ? -1 : ordered.indexOf(progress.currentDomain);
  return ordered.map((domain, index) => {
    const state: DomainProgressState = done.has(domain)
      ? "done"
      : failed.has(domain)
        ? "failed"
        : index <= currentIndex
          ? "active"
          : "pending";
    return { domain, label: labelFor(domain), state };
  });
}

/**
 * Only the API's `domainFailed` says that a domain failed: it survives grade
 * refinement, and the report text can quote a failure. A
 * domain in `inFlightDomains` has no result yet, because the runner writes it
 * only when the domain finishes: it is active. A saved result wins over that
 * list. Result domains missing from `domains` (a prompt turned off mid-run) are
 * appended so no finished domain disappears.
 *
 * While the run is active, a domain without a result waits. Once the run is
 * over (`runEnded`) nothing will audit it, so it counts as failed.
 */
export function buildAuditProgressRows(
  domains: string[],
  results: AuditResultLike[],
  inFlightDomains: readonly string[] = [],
  runEnded = false
): DomainProgressRow[] {
  const byDomain = new Map(results.map((result) => [result.auditPrompt.domain, result]));
  const inFlight = new Set(inFlightDomains);
  const ordered = unique([...domains, ...results.map((result) => result.auditPrompt.domain)]);
  return ordered.map((domain) => {
    const result = byDomain.get(domain);
    const label = labelFor(domain);
    if (result?.domainFailed) {
      const reason = notAuditedReason("FAILED", result.failureReason ?? null);
      return { domain, label, state: "failed", reason };
    }
    if (!result && runEnded) {
      return { domain, label, state: "failed", reason: notAuditedReason("MISSING", null) };
    }
    const state: DomainProgressState = result?.grade
      ? "done"
      : !result && inFlight.has(domain)
        ? "active"
        : "pending";
    return { domain, label, state };
  });
}

const STATE_LABEL: Record<DomainProgressState, string> = {
  pending: "waiting",
  active: "in progress",
  done: "done",
  failed: "failed",
};

const STATE_TEXT: Record<DomainProgressPhase, Record<DomainProgressState, string>> = {
  prompts: { pending: "Waiting", active: "Tailoring…", done: "Ready", failed: "Failed" },
  audit: { pending: "Waiting", active: "Analysing…", done: "Audited", failed: "Failed" },
};

/**
 * One box per domain, stacked on a numbered rail (the add-project wizard's
 * step rail). Each box has the domain name, its state and its own bar.
 */
export function DomainProgressRail({
  rows,
  phase,
  className,
}: {
  rows: DomainProgressRow[];
  phase: DomainProgressPhase;
  className?: string;
}) {
  return (
    <ol aria-label="Progress by domain" className={cn("flex flex-col", className)}>
      {rows.map((row, index) => (
        <li
          key={row.domain}
          data-state={row.state}
          aria-label={`${row.label}: ${STATE_LABEL[row.state]}`}
          className="flex gap-3"
        >
          <div aria-hidden="true" className="flex w-6 shrink-0 flex-col items-center">
            <RailMarker state={row.state} step={index + 1} />
            {index < rows.length - 1 && (
              <span className="w-px flex-1 border-l border-dashed border-ink-300 dark:border-ink-700" />
            )}
          </div>
          <div
            className={cn(
              "mb-1.5 flex min-w-0 flex-1 flex-col gap-1.5 rounded-[10px] border px-3.5 py-2",
              row.state === "active"
                ? "border-amber-500/30 bg-amber-50 dark:bg-amber-500/10"
                : "border-border bg-muted/30"
            )}
          >
            <div className="flex items-center gap-3">
              <span
                className={cn(
                  "truncate text-[13px]",
                  row.state === "active" && "font-semibold text-foreground",
                  row.state === "done" && "text-foreground",
                  row.state === "failed" && "text-red-700 dark:text-red-300",
                  row.state === "pending" && "text-muted-foreground"
                )}
              >
                {row.label}
              </span>
              <span
                className={cn(
                  "ml-auto shrink-0 font-mono text-[10.5px]",
                  row.state === "active" && "text-amber-600 dark:text-amber-400",
                  row.state === "done" && "text-grade-a",
                  row.state === "failed" && "text-red-700 dark:text-red-300",
                  row.state === "pending" && "text-ink-500"
                )}
              >
                {STATE_TEXT[phase][row.state]}
              </span>
            </div>
            <DomainBar state={row.state} />
            {row.reason && (
              <p className="break-words text-xs text-muted-foreground">{row.reason}</p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

function RailMarker({ state, step }: { state: DomainProgressState; step: number }) {
  const base = "mt-2.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full";
  if (state === "done") {
    return (
      <span className={cn(base, "bg-grade-a text-ink-0")}>
        <Check className="h-3.5 w-3.5" />
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className={cn(base, "bg-amber-500/15")}>
        <SpinningDomainIndicator />
      </span>
    );
  }
  if (state === "failed") {
    return (
      <span className={cn(base, "bg-grade-f text-ink-1000")}>
        <AlertTriangle className="h-3.5 w-3.5" />
      </span>
    );
  }
  return (
    <span
      className={cn(
        base,
        "border border-ink-300 font-mono text-[10px] text-ink-500 dark:border-ink-700"
      )}
    >
      {String(step).padStart(2, "0")}
    </span>
  );
}

function DomainBar({ state }: { state: DomainProgressState }) {
  return (
    <div className="h-[3px] w-full overflow-hidden rounded-[2px] bg-ink-200 dark:bg-ink-800">
      <div
        className={cn(
          "h-full rounded-[2px]",
          state === "done" && "w-full bg-grade-a",
          state === "active" && "w-1/3 animate-pulse bg-amber-500 motion-reduce:animate-none",
          state === "failed" && "w-full bg-grade-f",
          state === "pending" && "w-0"
        )}
      />
    </div>
  );
}
