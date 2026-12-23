/**
 * GitHub credential error classes.
 *
 * Kept in a dependency-free leaf module (no prisma / no app-client) so that both
 * `credentials.ts` and `app-client.ts` can import them without creating a circular
 * import or pulling heavy modules into every consumer's test graph.
 */

export class MissingPatError extends Error {
  constructor(projectId: string) {
    super(`No GitHub personal access token configured for project ${projectId}`);
    this.name = "MissingPatError";
  }
}

export class MissingInstallationError extends Error {
  constructor(projectId: string) {
    super(`No active GitHub App installation configured for project ${projectId}`);
    this.name = "MissingInstallationError";
  }
}

export class ProjectCredentialError extends Error {
  constructor(projectId: string) {
    super(`Project ${projectId} was not found`);
    this.name = "ProjectCredentialError";
  }
}

/**
 * Why a GitHub App project cannot reach its repository. Each value is a code of
 * the access check (`GithubAccessCode` in `repo-access.ts`): the credential shim
 * and the check answer the same project with the same code.
 */
export type SourceRefusalReason =
  | "source_disconnected"
  | "installation_suspended"
  | "installation_not_owned"
  | "github_repo_changed"
  | "github_access_lost";

const SOURCE_REFUSAL_STATES: Record<SourceRefusalReason, string> = {
  source_disconnected: "GitHub App source is disconnected",
  installation_suspended: "GitHub App installation is suspended",
  installation_not_owned: "GitHub App installation belongs to another user",
  github_repo_changed: "GitHub repository is not the repository the project stored",
  github_access_lost: "GitHub App cannot read the repository",
};

export class SourceDisconnectedError extends Error {
  constructor(
    projectId: string,
    public readonly reason: SourceRefusalReason
  ) {
    const state = SOURCE_REFUSAL_STATES[reason];
    super(`${state} for project ${projectId}`);
    this.name = "SourceDisconnectedError";
  }
}

/**
 * The repository at the project's GitHub path is not the repository the project
 * stored (another repository took the path). The message names no path and no
 * repository: it reaches the run's error message.
 */
export class GithubRepoChangedError extends Error {
  readonly code = "github_repo_changed";

  constructor(projectId: string) {
    super(`The GitHub repository of project ${projectId} is not the repository it was created with`);
    this.name = "GithubRepoChangedError";
  }
}

/** The project's managed clone is not on this host (never cloned, or removed by retention). */
export class CloneMissingError extends Error {
  constructor() {
    super("Repository has not been cloned yet");
    this.name = "CloneMissingError";
  }
}

/** The remote has no such branch: it was renamed, or deleted after a merge. */
export class RemoteBranchNotFoundError extends Error {
  constructor(public readonly branch: string) {
    super(`Branch "${branch}" does not exist in the remote repository`);
    this.name = "RemoteBranchNotFoundError";
  }
}
