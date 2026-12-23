/**
 * The branches of an existing project: the list for the branch picker of "Run
 * audit", and the check that runs before a run row exists.
 *
 * The caller verifies that the project belongs to the user. No value here holds a
 * credential, and git's own error text stays in the server log.
 */
import {
  assertFilesystemRepoAllowed,
  FilesystemDisabledError,
} from "@/lib/audit/tools/path-guard";
import { getCredentialForProject } from "@/lib/github/credentials";
import {
  MissingPatError,
  RemoteBranchNotFoundError,
  SourceDisconnectedError,
} from "@/lib/github/errors";
import { listRemoteBranches } from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";
import { raceAbort } from "@/lib/race-abort";
import {
  assertFsSourceBranch,
  FsBranchNotFoundError,
  isSavableBranch,
  listFsSourceBranches,
} from "@/lib/repo/fs-branches";
import { isGitSource } from "@/lib/repo/fs-working-copy";

export interface BranchProject {
  id: string;
  repoPath: string;
  /** The project's main branch. */
  branch: string;
}

export interface ProjectBranches {
  /**
   * The main branch, then the checked-out branch, then the others by name. Empty
   * for a plain folder, which has no branches.
   */
  branches: string[];
  mainBranch: string;
  /** The branch checked out in a filesystem source. Null for GitHub and for a plain folder. */
  currentBranch: string | null;
}

export interface LaunchBranch {
  /** The branch to store on the run. Null: the run reads the project's main branch. */
  branch: string | null;
  /** The run reads a branch other than the project's main branch. */
  offMain: boolean;
}

/** A branch request that the source cannot serve. `message` is for the user. */
export class BranchSourceError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 403 | 409 | 503,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "BranchSourceError";
  }
}

// One `git ls-remote` inside a request. The clone's own git timeout is minutes long.
const REMOTE_LIST_TIMEOUT_MS = 20_000;

const MAIN_BRANCH_RUN: LaunchBranch = { branch: null, offMain: false };

/** Throws `BranchSourceError` when the source cannot be read. */
export async function listProjectBranches(project: BranchProject): Promise<ProjectBranches> {
  return withSourceErrors(project, async () => {
    const source = await openSource(project);
    if (source.kind === "folder") {
      return { branches: [], mainBranch: project.branch, currentBranch: null };
    }

    let names: string[];
    let currentBranch: string | null = null;
    if (source.kind === "github") {
      names = await listGithubBranches(project, source.token);
    } else {
      const local = await listFsSourceBranches(source.path);
      names = local.branches;
      if (local.defaultBranch !== null && isSavableBranch(local.defaultBranch)) {
        currentBranch = local.defaultBranch;
      }
    }

    const first = currentBranch ? [project.branch, currentBranch] : [project.branch];
    return {
      // The picker sends the name back, so it offers only names the API accepts.
      branches: [...new Set([...first, ...names.filter(isSavableBranch)])],
      mainBranch: project.branch,
      currentBranch,
    };
  });
}

/**
 * The branch of a run that is about to be created. `requested` undefined is the
 * default launch: the main branch, with no check here, because the clone worker
 * reads it anyway. A plain folder has no branches and ignores `requested`. Throws
 * `BranchSourceError` when the source has no such branch or cannot be read.
 */
export async function resolveLaunchBranch(
  project: BranchProject,
  requested: string | undefined
): Promise<LaunchBranch> {
  if (requested === undefined) return MAIN_BRANCH_RUN;

  return withSourceErrors(project, async () => {
    const source = await openSource(project);
    if (source.kind === "folder") return MAIN_BRANCH_RUN;

    if (source.kind === "git-folder") {
      await assertFsSourceBranch(source.path, requested);
    } else {
      // Not the 60-second cache of the new-project form: a branch pushed a moment
      // ago must be found, and a deleted one must not.
      const branches = await listGithubBranches(project, source.token);
      if (!branches.includes(requested)) throw new RemoteBranchNotFoundError(requested);
    }
    return { branch: requested, offMain: requested !== project.branch };
  });
}

type BranchSource =
  | { kind: "github"; token: string }
  | { kind: "git-folder"; path: string }
  | { kind: "folder" };

async function openSource(project: BranchProject): Promise<BranchSource> {
  const credential = await getCredentialForProject(project.id);
  if (credential.kind === "disconnected") {
    throw new SourceDisconnectedError(project.id, credential.reason);
  }
  if (credential.kind !== "fs") return { kind: "github", token: credential.token };

  // The path passed this guard at create time, but FS_PROJECT_ROOT can narrow and
  // the path can become a symlink to a folder outside it.
  let path: string;
  try {
    path = await assertFilesystemRepoAllowed(project.repoPath);
  } catch (error) {
    if (error instanceof FilesystemDisabledError) throw error;
    throw new BranchSourceError(
      "invalid_filesystem_repo_path",
      400,
      "VibeAudit can no longer read the folder of this project. Check its path in Project Settings.",
      { cause: error }
    );
  }
  return (await isGitSource(path)) ? { kind: "git-folder", path } : { kind: "folder" };
}

async function listGithubBranches(project: BranchProject, token: string): Promise<string[]> {
  const signal = AbortSignal.timeout(REMOTE_LIST_TIMEOUT_MS);
  // The abort kills git. The race answers the request when git is slow to die.
  return raceAbort(listRemoteBranches({ url: project.repoPath, pat: token, signal }), signal);
}

const SOURCE_DISCONNECTED_MESSAGES: Record<SourceDisconnectedError["reason"], string> = {
  source_disconnected:
    "The GitHub source of this project is disconnected. Reconnect it, then try again.",
  installation_suspended:
    "The GitHub App installation is suspended. Unsuspend it on GitHub, then try again.",
  installation_not_owned:
    "This project used another user's GitHub App installation. Change its source, then try again.",
  github_repo_changed:
    "The repository at this GitHub path is not the one this project was created with. Change its source, then try again.",
  github_access_lost:
    "GitHub says the GitHub App can no longer read this repository. Check its access on GitHub, then try again.",
};

// Every failure leaves with a fixed message for the user. The text of git, the
// network or GitHub goes to the log only.
async function withSourceErrors<T>(project: BranchProject, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const failure = toBranchSourceError(error);
    const detail = failure.cause ?? error;
    log.warn("[ProjectBranches] Branch request refused", {
      projectId: project.id,
      code: failure.code,
      error: detail instanceof Error ? detail.message : String(detail),
    });
    throw failure;
  }
}

function toBranchSourceError(error: unknown): BranchSourceError {
  if (error instanceof BranchSourceError) return error;
  const failure = (code: string, status: BranchSourceError["status"], message: string) =>
    new BranchSourceError(code, status, message, { cause: error });

  if (error instanceof FsBranchNotFoundError) return failure(error.code, 400, error.message);
  if (error instanceof RemoteBranchNotFoundError) {
    return failure(
      "branch_not_found",
      400,
      `Branch "${error.branch}" does not exist on GitHub. Choose another branch.`
    );
  }
  if (error instanceof SourceDisconnectedError) {
    return failure(error.reason, 409, SOURCE_DISCONNECTED_MESSAGES[error.reason]);
  }
  if (error instanceof MissingPatError) {
    return failure(
      "github_token_missing",
      400,
      "No GitHub token configured. Add one in Settings, then try again."
    );
  }
  if (error instanceof FilesystemDisabledError) {
    return failure(
      "filesystem_disabled",
      403,
      "Filesystem projects are turned off on this instance."
    );
  }
  return failure(
    "branch_list_failed",
    503,
    "VibeAudit could not read the branches of this project. Try again in a moment."
  );
}
