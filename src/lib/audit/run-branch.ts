/**
 * The branch a run describes. Its report, its domain re-audits and its re-checks
 * all read this branch: the project's own branch can change after the run. A run
 * from before the branch was stored has none, so it counts as the project's.
 */
export function branchOfRun(run: { branch: string | null }, project: { branch: string }): string {
  return run.branch ?? project.branch;
}

/** What the user sees when the branch of a run is gone (renamed, or deleted after a merge). */
export function missingBranchMessage(branch: string, projectBranch: string): string {
  return branch === projectBranch
    ? `Branch "${branch}" no longer exists. Choose another branch in Project Settings, then run an audit.`
    : `Branch "${branch}" no longer exists. Run an audit on "${projectBranch}".`;
}
