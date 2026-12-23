/**
 * The local branches of a filesystem project's source.
 *
 * The working copy of a git source is a clone of the project's branch
 * (`src/lib/repo/fs-working-copy.ts`), so a branch the source does not have
 * fails the run in PREPARING_CLONE. The new-project form reads the branches
 * here to offer only real ones, and the create and update routes refuse a
 * missing branch before any project or run row exists.
 *
 * A folder without git has no branches: its copy ignores the project's branch.
 * The source is only read, never written.
 */
import { simpleGit } from "simple-git";

import { isGitSource } from "@/lib/repo/fs-working-copy";
import { BRANCH_SAFE_REGEX } from "@/lib/schemas/project";

export interface FsSourceBranches {
  /** The source has a `.git` entry: the copy is a clone of one branch. */
  isGitRepo: boolean;
  /** Local branch names, sorted. Empty for a folder without git. */
  branches: string[];
  /** The branch checked out in the source, or null (detached HEAD, no git). */
  defaultBranch: string | null;
}

// A local `for-each-ref` reads the ref store only. This bounds a hung git call.
const GIT_TIMEOUT_MS = 15_000;
// Branch names listed in the error message, at most this many.
const MESSAGE_BRANCHES_MAX = 10;
const HEADS_PREFIX = "refs/heads/";
// The project schemas cap a branch name at this length.
const BRANCH_MAX_LENGTH = 200;

export class FsBranchNotFoundError extends Error {
  readonly code = "branch_not_found";

  constructor(
    readonly branch: string,
    readonly branches: string[]
  ) {
    super(branchNotFoundMessage(branch, branches));
    this.name = "FsBranchNotFoundError";
  }
}

export async function listFsSourceBranches(sourcePath: string): Promise<FsSourceBranches> {
  if (!(await isGitSource(sourcePath))) {
    return { isGitRepo: false, branches: [], defaultBranch: null };
  }

  const git = simpleGit({
    baseDir: sourcePath,
    // A mount owned by another uid is "dubious" to git, like in the working copy.
    config: [`safe.directory=${sourcePath}`, `safe.directory=${sourcePath}/.git`],
    // simple-git warns on config keys outside its known-safe list (and v5 blocks them).
    allowConfig: ["safe.directory"],
    timeout: { block: GIT_TIMEOUT_MS },
  });
  // `%(HEAD)` is `*` on the checked-out branch: one call gives the list and HEAD.
  const output = await git.raw([
    "for-each-ref",
    "--format=%(HEAD)%(refname)",
    HEADS_PREFIX,
  ]);

  const branches: string[] = [];
  let defaultBranch: string | null = null;
  for (const line of output.split("\n")) {
    const marker = line.charAt(0);
    const ref = line.slice(1).trim();
    if (!ref.startsWith(HEADS_PREFIX)) continue;
    const name = ref.slice(HEADS_PREFIX.length);
    branches.push(name);
    if (marker === "*") defaultBranch = name;
  }
  branches.sort();
  return { isGitRepo: true, branches, defaultBranch };
}

/**
 * The branches a project can be saved with, for the new-project form. git
 * accepts names the project schemas refuse (`feature+flag`), so only names
 * that pass `BRANCH_SAFE_REGEX` are offered. HEAD stays the default only when
 * it passes too.
 */
export function savableFsSourceBranches(result: FsSourceBranches): FsSourceBranches {
  const defaultBranch =
    result.defaultBranch !== null && isSavableBranch(result.defaultBranch)
      ? result.defaultBranch
      : null;
  return { ...result, branches: result.branches.filter(isSavableBranch), defaultBranch };
}

/** True when the project and run schemas accept the name. */
export function isSavableBranch(branch: string): boolean {
  return branch.length <= BRANCH_MAX_LENGTH && BRANCH_SAFE_REGEX.test(branch);
}

/**
 * Throws `FsBranchNotFoundError` when the source is a git repo without `branch`.
 * A folder without git passes: its copy does not use the branch.
 */
export async function assertFsSourceBranch(sourcePath: string, branch: string): Promise<void> {
  const { isGitRepo, branches } = await listFsSourceBranches(sourcePath);
  if (isGitRepo && !branches.includes(branch)) {
    throw new FsBranchNotFoundError(branch, branches);
  }
}

function branchNotFoundMessage(branch: string, branches: string[]): string {
  // No local branch: a repo without commits, or a detached checkout with commits.
  if (branches.length === 0) {
    return `Branch "${branch}" does not exist in this folder. Its git repo has no local branches. Create one, then try again.`;
  }
  const listed = branches.slice(0, MESSAGE_BRANCHES_MAX).join(", ");
  const more = branches.length > MESSAGE_BRANCHES_MAX ? ", …" : "";
  return `Branch "${branch}" does not exist in this folder. Its branches: ${listed}${more}.`;
}
