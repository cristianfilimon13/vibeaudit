import type { AuditRunStatus } from "@/generated/prisma";

// Single source of truth. The partial unique index
// `audit_runs_one_active_per_project` enumerates
// RUN_SLOT_STATUSES (= ACTIVE_AUDIT_STATUSES + AWAITING_CHECKLIST_APPROVAL)
// verbatim — keep them in sync. Never redefine a local subset of active statuses;
// import ACTIVE_AUDIT_STATUSES / RUN_SLOT_STATUSES from here instead.

export const PREPARING_STATUSES = [
  "PREPARING_CLONE",
  "PREPARING_INDEX",
  "PREPARING_PROMPTS",
  "PREPARING_CHECKLIST", // Compiled-checklist mode compiles the list
] as const satisfies readonly AuditRunStatus[];

export const ACTIVE_AUDIT_STATUSES = [
  ...PREPARING_STATUSES,
  "PENDING",
  "RUNNING",
  "PARSING",
  "REFINING",
  "RECONCILING",
] as const satisfies readonly AuditRunStatus[];

// The statuses that hold a project's single run slot. A run in
// AWAITING_CHECKLIST_APPROVAL waits for the user for hours or days, so it is NOT
// active for the watchdog (never in ACTIVE_AUDIT_STATUSES), but it still blocks a
// second run on the same project. The partial unique index
// `audit_runs_one_active_per_project` enumerates exactly this list, and so do the
// idempotent launch lookup, audit-one and cancel.
export const RUN_SLOT_STATUSES = [
  ...ACTIVE_AUDIT_STATUSES,
  "AWAITING_CHECKLIST_APPROVAL",
] as const satisfies readonly AuditRunStatus[];

export const TERMINAL_AUDIT_STATUSES = [
  "COMPLETED",
  "FAILED",
  "CANCELED",
] as const satisfies readonly AuditRunStatus[];

// A run in one of these statuses refuses every later worker write: the user
// canceled it, or it failed. COMPLETED is absent on purpose. A
// single-domain re-audit and a refinement re-run still write to a completed run.
export const WRITE_CLOSED_STATUSES = [
  "CANCELED",
  "FAILED",
] as const satisfies readonly AuditRunStatus[];

// The run phases that clone the repository or index the fresh clone. A manual
// clone at the same time would queue a second clone of the same project.
export const CLONE_BUSY_RUN_STATUSES = [
  "PREPARING_CLONE",
  "PREPARING_INDEX",
] as const satisfies readonly AuditRunStatus[];

// Partition of the ACTIVE statuses by which staleness signal the watchdog
// trusts. PROGRESS_TRACKED statuses run a progress-aware heartbeat
// (withAuditRunHeartbeat) that keeps updatedAt artificially fresh — so a wedged run
// is only visible via lastProgressAt. OPAQUE_PROGRESS uses updatedAt for
// liveness: PREPARING_INDEX has a 60s heartbeat and a separate total deadline,
// PREPARING_CLONE has a clone deadline, and PENDING waits in a queue. The two
// sets MUST partition ACTIVE_AUDIT_STATUSES (asserted in the watchdog integration test).
export const PROGRESS_TRACKED_STATUSES = [
  "PREPARING_PROMPTS",
  "PREPARING_CHECKLIST",
  "RUNNING",
  "PARSING",
  "REFINING",
  "RECONCILING",
] as const satisfies readonly AuditRunStatus[];

export const OPAQUE_PROGRESS_STATUSES = [
  "PREPARING_CLONE",
  "PREPARING_INDEX",
  "PENDING",
] as const satisfies readonly AuditRunStatus[];

export type PreparingStatus = (typeof PREPARING_STATUSES)[number];
export type ActiveAuditStatus = (typeof ACTIVE_AUDIT_STATUSES)[number];
export type RunSlotStatus = (typeof RUN_SLOT_STATUSES)[number];
export type TerminalAuditStatus = (typeof TERMINAL_AUDIT_STATUSES)[number];
export type ProgressTrackedStatus = (typeof PROGRESS_TRACKED_STATUSES)[number];

const PREPARING_SET = new Set<AuditRunStatus>(PREPARING_STATUSES);
const ACTIVE_SET = new Set<AuditRunStatus>(ACTIVE_AUDIT_STATUSES);
const RUN_SLOT_SET = new Set<AuditRunStatus>(RUN_SLOT_STATUSES);
const TERMINAL_SET = new Set<AuditRunStatus>(TERMINAL_AUDIT_STATUSES);
const PROGRESS_TRACKED_SET = new Set<AuditRunStatus>(PROGRESS_TRACKED_STATUSES);

export function isPreparingStatus(status: AuditRunStatus): status is PreparingStatus {
  return PREPARING_SET.has(status);
}

// True when the run's phase advances lastProgressAt via the heartbeat, so
// the watchdog must read lastProgressAt (not the heartbeat-bumped updatedAt) for it.
export function isProgressTrackedStatus(
  status: AuditRunStatus
): status is ProgressTrackedStatus {
  return PROGRESS_TRACKED_SET.has(status);
}

export function isActiveStatus(status: AuditRunStatus): status is ActiveAuditStatus {
  return ACTIVE_SET.has(status);
}

// True when the run occupies its project's single run slot —
// every active status plus AWAITING_CHECKLIST_APPROVAL.
export function isRunSlotStatus(status: AuditRunStatus): status is RunSlotStatus {
  return RUN_SLOT_SET.has(status);
}

export function isTerminalStatus(status: AuditRunStatus): status is TerminalAuditStatus {
  return TERMINAL_SET.has(status);
}

// Authoritative run-state transition table. Maps each target status to
// the set of source statuses it may legally be reached from. This is the single
// source of truth for "who may change a run's state, and from where" — every
// status mutation goes through `transitionRun` (src/lib/audit/run-transitions.ts),
// which performs a conditional `updateMany where status IN RUN_TRANSITIONS[to]`.
//
// The `Record<AuditRunStatus, …>` type forces exhaustiveness: adding a new
// AuditRunStatus enum member is a compile error until it is given an entry here.
//
// FAILED/CANCELED are reachable from every non-terminal status, so they reuse
// RUN_SLOT_STATUSES verbatim (the active statuses plus the
// AWAITING_CHECKLIST_APPROVAL wait). The partial unique index
// `audit_runs_one_active_per_project` enumerates the SAME set — adding a new
// non-terminal status requires updating both this module and that index predicate
// simultaneously.
// The PREPARING_*/RUNNING/REFINING/RECONCILING self-loops (a status appearing in
// its own valid-from set) are deliberate: each phase worker re-affirms its own
// status on (re)entry — both to clear a prior attempt's `failedPhase`/`errorMessage`
// and to stay idempotent when the watchdog requeues a still-active run for the same
// phase. Without the self-loop, a requeued worker's entry write would be rejected
// and the worker would no-op out of a healthy run.
export const RUN_TRANSITIONS: Record<AuditRunStatus, readonly AuditRunStatus[]> = {
  PREPARING_CLONE: ["PREPARING_CLONE"], // create + clone-worker re-affirm/requeue
  PREPARING_INDEX: ["PREPARING_CLONE", "PREPARING_INDEX"],
  PREPARING_PROMPTS: ["PREPARING_CLONE", "PREPARING_INDEX", "PREPARING_PROMPTS"],
  // Checklist compile follows clone/index/prompts; self-loop = re-affirm/requeue.
  PREPARING_CHECKLIST: [
    "PREPARING_CLONE",
    "PREPARING_INDEX",
    "PREPARING_PROMPTS",
    "PREPARING_CHECKLIST",
  ],
  AWAITING_CHECKLIST_APPROVAL: ["PREPARING_CHECKLIST"],
  PENDING: [
    "PREPARING_CLONE",
    "PREPARING_INDEX",
    "PREPARING_PROMPTS",
    "PREPARING_CHECKLIST", // Approved list already on file
    "AWAITING_CHECKLIST_APPROVAL", // The approval route resumes the run
  ],
  RUNNING: ["PENDING", "RUNNING"], // RUNNING→RUNNING = continue/heartbeat
  PARSING: ["RUNNING"],
  REFINING: ["PARSING", "REFINING"],
  RECONCILING: ["REFINING", "RECONCILING"],
  COMPLETED: ["PARSING", "REFINING", "RECONCILING"],
  FAILED: RUN_SLOT_STATUSES, // every non-terminal status
  CANCELED: RUN_SLOT_STATUSES, // every non-terminal status
};

export type AuditRunStatusLabel =
  | "Audit preparing…"
  | "Compiling checklist…"
  | "Waiting for your approval"
  | "Audit running…"
  | "Refining…"
  | "Reconciling…"
  | "Done"
  | "Canceled"
  | "Failed";

export function statusLabel(status: AuditRunStatus): AuditRunStatusLabel {
  // Checked before isPreparingStatus, which also matches PREPARING_CHECKLIST.
  if (status === "PREPARING_CHECKLIST") return "Compiling checklist…";
  if (status === "AWAITING_CHECKLIST_APPROVAL") return "Waiting for your approval";
  if (isPreparingStatus(status)) return "Audit preparing…";
  if (status === "REFINING") return "Refining…";
  if (status === "RECONCILING") return "Reconciling…";
  if (status === "COMPLETED") return "Done";
  if (status === "CANCELED") return "Canceled";
  if (status === "FAILED") return "Failed";
  return "Audit running…";
}
