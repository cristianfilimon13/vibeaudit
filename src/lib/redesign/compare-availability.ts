// Compare needs two COMPLETED runs: FAILED and CANCELED runs have no report to
// compare. A domain re-audit (POST /api/projects/[id]/audit-one) re-scores the
// latest COMPLETED run in place, so it never adds a run to compare.
const MIN_COMPLETED_RUNS = 2;

/** Why the project cannot compare audits yet, or null when it can. */
export function compareUnavailableReason(completedRunCount: number): string | null {
  if (completedRunCount >= MIN_COMPLETED_RUNS) return null;
  if (completedRunCount === 0) {
    return "Compare needs two completed audits. This project has none yet.";
  }
  return "Compare needs two completed audits. This project has 1. A domain re-audit updates that audit; it doesn't add a new one.";
}
