import type { AuditDomain } from "@/generated/prisma";
import { detectedPhasesSchema } from "@/lib/schemas/project-config";

/**
 * The plan the runner writes on `AuditRun.phasePlan`: the phases this execution
 * walks, each kept to the domains the run has a prompt for. A phase can be
 * empty: `currentPhase` (1-based) indexes the plan, so no phase is dropped.
 */
export function buildAuditPhasePlan(
  phases: readonly AuditDomain[][],
  auditedDomains: Iterable<AuditDomain>
): AuditDomain[][] {
  const audited = new Set(auditedDomains);
  return phases.map((phase) => phase.filter((domain) => audited.has(domain)));
}

/** The run's stored plan, or null for a run without one or a malformed value. */
export function parseAuditPhasePlan(value: unknown): AuditDomain[][] | null {
  const parsed = detectedPhasesSchema.shape.phases.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export interface LiveAuditProgress {
  /** The run's domains in the order the run audits them. */
  order: AuditDomain[];
  /** The domains the runner audits now. They have no result row yet. */
  inFlightDomains: AuditDomain[];
}

/**
 * The runner writes a domain's result only when the domain finishes, so the
 * result rows cannot say which domain is in progress. The runner walks its
 * plan phase by phase and records `currentPhase`. A CLI engine audits one
 * domain of the phase at a time, in phase order; the other engines audit the
 * whole phase at once.
 */
export function planLiveAuditProgress({
  phases,
  currentPhase,
  serial,
  finishedDomains,
}: {
  phases: AuditDomain[][];
  currentPhase: number | null;
  serial: boolean;
  finishedDomains: readonly AuditDomain[];
}): LiveAuditProgress {
  const finished = new Set(finishedDomains);
  const phase =
    currentPhase !== null && currentPhase >= 1 ? phases[currentPhase - 1] ?? [] : [];
  const unfinished = [...new Set(phase.filter((domain) => !finished.has(domain)))];
  return {
    order: [...new Set(phases.flat())],
    inFlightDomains: serial ? unfinished.slice(0, 1) : unfinished,
  };
}
