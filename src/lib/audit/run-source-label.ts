export interface RunSource {
  branch?: string | null;
  headSha?: string | null;
  offMain?: boolean;
}

/** Why a run on another branch changes no number of the project. */
export const OFF_MAIN_NOTE =
  "Not on the main branch. This run does not count in the project grade.";

/** The same note for a list row, next to the run's `branch@sha`. */
export const OFF_MAIN_SHORT_NOTE = "not on main";

/**
 * The code a run audited, as `branch@sha` (7 characters). Null when the run has
 * no commit: a plain folder, or a run that has not read its source yet. A run off
 * the main branch has its branch from the launch, so it shows that meanwhile.
 */
export function runSourceLabel(run: RunSource): string | null {
  if (!run.branch) return null;
  if (run.headSha) return `${run.branch}@${run.headSha.slice(0, 7)}`;
  return run.offMain ? run.branch : null;
}
