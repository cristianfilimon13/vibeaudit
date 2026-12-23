// The phases of a single-domain re-audit, in run order. The worker writes the
// current one into the audit-one lock (`setAuditOneLockPhase`); the domain page
// reads it through GET /api/projects/[id]/audit-one and shows the steps.
// A pure module: the server and the client both import it.
export const AUDIT_ONE_PHASES = ["preparing", "auditing", "checking", "matching", "scoring"] as const;

export type AuditOnePhase = (typeof AUDIT_ONE_PHASES)[number];

export function isAuditOnePhase(value: unknown): value is AuditOnePhase {
  return (AUDIT_ONE_PHASES as readonly unknown[]).includes(value);
}

/**
 * A re-audit's progress on the client clock. `phase` is null while the job
 * waits in the queue (the lock has no phase yet).
 */
export interface AuditOneProgress {
  startedAtMs: number;
  phase: AuditOnePhase | null;
  phaseStartedAtMs: number | null;
}
