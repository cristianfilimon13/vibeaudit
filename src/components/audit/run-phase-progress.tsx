import { Check, Loader2, X, AlertTriangle } from "lucide-react";

import type { AuditRunFailedPhase, AuditRunStatus } from "@/generated/prisma";
import { cn } from "@/lib/utils";

type SegmentKey = "indexing" | "running" | "refining" | "done";
type SegmentState = "pending" | "active" | "done" | "failed" | "canceled";

const SEGMENTS: { key: SegmentKey; label: string }[] = [
  { key: "indexing", label: "Indexing" },
  { key: "running", label: "Running" },
  { key: "refining", label: "Refining" },
  { key: "done", label: "Done" },
];

const STATUS_TO_SEGMENT: Record<AuditRunStatus, SegmentKey> = {
  PREPARING_CLONE: "indexing",
  PREPARING_INDEX: "indexing",
  PREPARING_PROMPTS: "indexing",
  PENDING: "running",
  RUNNING: "running",
  PARSING: "running",
  REFINING: "refining",
  RECONCILING: "refining",
  COMPLETED: "done",
  FAILED: "running",
  CANCELED: "running",
  // The checklist steps share the PREPARING_PROMPTS segment.
  PREPARING_CHECKLIST: "indexing",
  AWAITING_CHECKLIST_APPROVAL: "indexing",
};

const FAILED_PHASE_TO_SEGMENT: Record<AuditRunFailedPhase, SegmentKey> = {
  CLONE: "indexing",
  INDEX: "indexing",
  PROMPTS: "indexing",
  AUDIT: "running",
  REFINE: "refining",
  RECONCILE: "refining",
  CHECKLIST_COMPILE: "indexing", // same segment as PROMPTS
  CHECKS: "running", // same segment as AUDIT
};

const SUB_LABEL_BY_STATUS: Record<Exclude<AuditRunStatus, "RUNNING">, string> = {
  PREPARING_CLONE: "Cloning repository…",
  PREPARING_INDEX: "Building code graph…",
  PREPARING_PROMPTS: "Generating prompts…",
  PENDING: "Queued for audit…",
  PARSING: "Parsing results…",
  REFINING: "Refining findings…",
  RECONCILING: "Reconciling with previous run…",
  COMPLETED: "Audit complete.",
  FAILED: "Audit failed.",
  CANCELED: "Canceled.",
  PREPARING_CHECKLIST: "Compiling checklist…",
  AWAITING_CHECKLIST_APPROVAL: "Waiting for your approval",
};

interface RunPhaseProgressProps {
  status: AuditRunStatus;
  failedPhase?: AuditRunFailedPhase | null;
  errorMessage?: string | null;
  /** How many domains the run audits. Leave it out while the number is unknown. */
  domainCount?: number;
  className?: string;
}

export function RunPhaseProgress({
  status,
  failedPhase,
  errorMessage,
  domainCount,
  className,
}: RunPhaseProgressProps) {
  const segmentStates = deriveSegmentStates(status, failedPhase ?? null);
  const subLabel = deriveSubLabel(status, errorMessage ?? null, domainCount);
  const subLabelTone = deriveSubLabelTone(status);

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div
        className="flex w-full items-center gap-2"
        role="list"
        aria-label="Audit run progress"
      >
        {SEGMENTS.map(({ key, label }) => {
          const state = segmentStates[key];
          return (
            <div
              key={key}
              role="listitem"
              data-state={state}
              aria-label={`${label}: ${state}`}
              className="flex flex-1 items-center gap-2"
            >
              <SegmentIcon state={state} />
              <div className="flex flex-1 flex-col gap-1">
                <span
                  className={cn(
                    "text-xs font-medium",
                    state === "done" && "text-emerald-700 dark:text-emerald-300",
                    state === "active" && "text-amber-700 dark:text-amber-300",
                    state === "pending" && "text-ink-500 dark:text-ink-400",
                    state === "failed" && "text-red-700 dark:text-red-300",
                    state === "canceled" && "text-ink-500 line-through dark:text-ink-400"
                  )}
                >
                  {label}
                </span>
                <SegmentBar state={state} />
              </div>
            </div>
          );
        })}
      </div>
      {subLabel ? (
        <p
          aria-live="polite"
          className={cn(
            "text-sm",
            subLabelTone === "active" && "text-ink-700 dark:text-ink-200",
            subLabelTone === "muted" && "text-ink-500 dark:text-ink-400",
            subLabelTone === "failed" && "text-red-700 dark:text-red-300"
          )}
        >
          {subLabel}
        </p>
      ) : null}
    </div>
  );
}

function SegmentIcon({ state }: { state: SegmentState }) {
  if (state === "done") {
    return (
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-300">
        <Check className="h-3 w-3" aria-hidden />
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
      </span>
    );
  }
  if (state === "failed") {
    return (
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-red-500/15 text-red-600 dark:text-red-300">
        <AlertTriangle className="h-3 w-3" aria-hidden />
      </span>
    );
  }
  if (state === "canceled") {
    return (
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-ink-200 text-ink-500 dark:bg-ink-800 dark:text-ink-400">
        <X className="h-3 w-3" aria-hidden />
      </span>
    );
  }
  return (
    <span className="flex h-5 w-5 items-center justify-center rounded-full border border-ink-300 text-ink-400 dark:border-ink-700 dark:text-ink-500">
      <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
    </span>
  );
}

function SegmentBar({ state }: { state: SegmentState }) {
  return (
    <div className="h-[3px] w-full overflow-hidden rounded-[2px] bg-ink-200 dark:bg-ink-800">
      <div
        className={cn(
          "h-full rounded-[2px] transition-[width] duration-500",
          state === "done" && "w-full bg-emerald-500",
          state === "active" && "w-1/2 animate-pulse bg-amber-500",
          state === "failed" && "w-full bg-red-500",
          state === "canceled" && "w-1/2 bg-ink-400",
          state === "pending" && "w-0 bg-transparent"
        )}
      />
    </div>
  );
}

export function deriveSegmentStates(
  status: AuditRunStatus,
  failedPhase: AuditRunFailedPhase | null
): Record<SegmentKey, SegmentState> {
  if (status === "COMPLETED") {
    return {
      indexing: "done",
      running: "done",
      refining: "done",
      done: "done",
    };
  }

  if (status === "FAILED") {
    const failedSegment = failedPhase
      ? FAILED_PHASE_TO_SEGMENT[failedPhase]
      : STATUS_TO_SEGMENT.RUNNING;
    return mapSegments((segment, index) => {
      const failedIndex = SEGMENTS.findIndex((s) => s.key === failedSegment);
      if (segment === failedSegment) return "failed";
      if (index < failedIndex) return "done";
      return "pending";
    });
  }

  if (status === "CANCELED") {
    const canceledSegment = STATUS_TO_SEGMENT[status];
    return mapSegments((segment, index) => {
      const canceledIndex = SEGMENTS.findIndex((s) => s.key === canceledSegment);
      if (index < canceledIndex) return "done";
      if (segment === canceledSegment) return "canceled";
      return "pending";
    });
  }

  const activeSegment = STATUS_TO_SEGMENT[status];
  return mapSegments((segment, index) => {
    const activeIndex = SEGMENTS.findIndex((s) => s.key === activeSegment);
    if (segment === activeSegment) return "active";
    if (index < activeIndex) return "done";
    return "pending";
  });
}

function mapSegments(
  fn: (segment: SegmentKey, index: number) => SegmentState
): Record<SegmentKey, SegmentState> {
  return SEGMENTS.reduce(
    (acc, { key }, index) => {
      acc[key] = fn(key, index);
      return acc;
    },
    {} as Record<SegmentKey, SegmentState>
  );
}

function deriveSubLabel(
  status: AuditRunStatus,
  errorMessage: string | null,
  domainCount: number | undefined
): string | null {
  if (status === "FAILED" && errorMessage) return errorMessage;
  if (status === "RUNNING") {
    if (!domainCount) return "Auditing domains…";
    return `Auditing ${domainCount} ${domainCount === 1 ? "domain" : "domains"}…`;
  }
  return SUB_LABEL_BY_STATUS[status];
}

function deriveSubLabelTone(
  status: AuditRunStatus
): "active" | "muted" | "failed" {
  if (status === "FAILED") return "failed";
  if (status === "COMPLETED" || status === "CANCELED") return "muted";
  return "active";
}
