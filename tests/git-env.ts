// The git variables that tie a process to one repo: the list
// `git rev-parse --local-env-vars` prints, which git itself clears when it
// moves into another repo. Tests create throwaway repos, so none of these may
// leak in from the repo that runs the suite (a git hook sets some of them).
// tests/unit/test-env-git-isolation.test.ts checks this list against git's.
export const REPO_LOCAL_GIT_ENV_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
] as const;

export function clearRepoLocalGitEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of REPO_LOCAL_GIT_ENV_VARS) {
    delete env[name];
  }
}
