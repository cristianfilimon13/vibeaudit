import type { Octokit } from "@octokit/rest";
import type { NextResponse } from "next/server";

import { ProjectDisconnectReason } from "@/generated/prisma";
import { conflict, serviceUnavailable } from "@/lib/api/helpers";
import { parseGithubRepoPath } from "@/lib/audit/source-swap";
import { type InstallationTokenScope, withInstallationAuth } from "@/lib/github/app-client";
import { SourceDisconnectedError } from "@/lib/github/errors";
import {
  classifyGithubFailure,
  GithubUnavailableError,
} from "@/lib/github/fetch-deadline";
import { effectiveDisconnectReason } from "@/lib/github/project-disconnect";
import { type GithubUserCallResult, withGithubUserOctokit } from "@/lib/github/user-token";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

// The one check that decides whether a user may read a GitHub App repository.
// It asks GitHub live, with the user's token and with the installation's token,
// on every call: it writes nothing to the database and caches nothing. A lost
// access refuses the action; the next action checks again.

export type GithubAccessCode =
  | "github_not_linked"
  | "github_reauth_required"
  | "github_access_lost"
  | "github_repo_changed"
  | "source_disconnected"
  | "installation_not_owned"
  | "installation_suspended"
  | "github_unavailable";

/** `status` is 503 only for `github_unavailable`; `reason` only with `source_disconnected`. */
export type GithubAccessFailure = {
  code: GithubAccessCode;
  status: 409 | 503;
  reason?: ProjectDisconnectReason;
};

export type ProjectAccessResult =
  | { ok: true }
  | { ok: false; failure: GithubAccessFailure };

export type CandidateAccessResult =
  | { ok: true; repoId: bigint }
  | { ok: false; failure: GithubAccessFailure };

type Refusal = { ok: false; failure: GithubAccessFailure };

function refused(code: GithubAccessCode, reason?: ProjectDisconnectReason): Refusal {
  const status = code === "github_unavailable" ? 503 : 409;
  return { ok: false, failure: reason ? { code, status, reason } : { code, status } };
}

type RepoAccessInput = {
  userId: string;
  installationId: bigint;
  /** What the installation's token covers: the stored repository, or the installation read-only. */
  installationScope: InstallationTokenScope;
  repoPath: string;
  /** Absent: the repository id is not known yet and comes from GitHub. */
  expectedRepoId?: bigint;
  projectId?: string;
};

type GithubRepo = { owner: string; repo: string };

/** What the user's token sees at the path. */
type UserView =
  | { kind: "visible"; repoId: bigint }
  | { kind: "repo_changed" }
  | { kind: "not_in_installation" };

type CheckStep = "user" | "installation";

/**
 * A failed GitHub call: the deadline fetch gave up, or GitHub answered with an
 * HTTP status (Octokit's RequestError, which also wraps a failed transport).
 * Any other error is a bug or a database failure, and the caller sees it as is.
 */
function isGithubCallFailure(error: unknown): boolean {
  if (error instanceof GithubUnavailableError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { status?: unknown }).status === "number"
  );
}

/**
 * Turns a failed GitHub call into a refusal. A refused request at either token
 * means the access is lost; a GitHub that cannot answer fails the check closed.
 */
function refusalForFailure(
  error: unknown,
  step: CheckStep,
  input: RepoAccessInput
): Refusal {
  const context = {
    userId: input.userId,
    projectId: input.projectId,
    installationId: String(input.installationId),
    step,
  };

  // GitHub would not mint the installation token for the repository, or refused
  // a fresh token twice in a row.
  if (error instanceof SourceDisconnectedError) {
    log.warn("github_access_check_refused", { ...context, kind: "installation_token_refused" });
    return refused("github_access_lost");
  }
  if (!isGithubCallFailure(error)) throw error;

  const kind = classifyGithubFailure(error);
  const unavailable = kind === "unavailable";
  log.warn(unavailable ? "github_access_check_unavailable" : "github_access_check_refused", {
    ...context,
    kind,
    status: (error as { status?: unknown }).status,
    error: error instanceof Error ? error.message : String(error),
  });
  return refused(unavailable ? "github_unavailable" : "github_access_lost");
}

/**
 * GitHub shows a public repository to every user, so a readable public repository
 * says nothing about this installation. The installation's repository list, as
 * this user sees it, must hold the id. Reads page after page until it finds it.
 */
async function userInstallationListsRepo(
  octokit: Octokit,
  installationId: bigint,
  repoId: bigint
): Promise<boolean> {
  const pages = octokit.paginate.iterator(
    "GET /user/installations/{installation_id}/repositories",
    { installation_id: Number(installationId), per_page: 100 }
  );
  for await (const page of pages) {
    if (page.data.some((listed) => BigInt(listed.id) === repoId)) return true;
  }
  return false;
}

async function readUserView(
  octokit: Octokit,
  repo: GithubRepo,
  input: RepoAccessInput
): Promise<UserView> {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}", repo);
  const repoId = BigInt(data.id);
  if (input.expectedRepoId !== undefined && repoId !== input.expectedRepoId) {
    return { kind: "repo_changed" };
  }
  if (
    data.private === false &&
    !(await userInstallationListsRepo(octokit, input.installationId, repoId))
  ) {
    return { kind: "not_in_installation" };
  }
  return { kind: "visible", repoId };
}

/**
 * The user's token and the installation's token both read the repository at the
 * path, with the same id. The user's call refreshes the token on a 401; the
 * installation's call re-mints its token on a 401.
 */
async function verifyRepoAccess(input: RepoAccessInput): Promise<CandidateAccessResult> {
  const repo = parseGithubRepoPath(input.repoPath);
  if (!repo) return refused("github_access_lost");

  let userCall: GithubUserCallResult<UserView>;
  try {
    userCall = await withGithubUserOctokit(input.userId, (octokit) =>
      readUserView(octokit, repo, input)
    );
  } catch (error) {
    return refusalForFailure(error, "user", input);
  }
  if (!userCall.ok) return refused(userCall.reason);
  if (userCall.value.kind === "repo_changed") return refused("github_repo_changed");
  if (userCall.value.kind === "not_in_installation") return refused("github_access_lost");
  const { repoId } = userCall.value;

  let installationRepoId: bigint;
  try {
    installationRepoId = await withInstallationAuth(
      input.installationId,
      input.installationScope,
      async (octokit) => {
        const { data } = await octokit.request("GET /repos/{owner}/{repo}", repo);
        return BigInt(data.id);
      },
      { projectId: input.projectId }
    );
  } catch (error) {
    return refusalForFailure(error, "installation", input);
  }
  if (installationRepoId !== repoId) return refused("github_access_lost");

  return { ok: true, repoId };
}

/**
 * The access check for an existing project, before a launch or a read of its
 * code. A project that is missing, deleted or not on a GitHub App passes: the
 * route checks ownership, and the other sources have no live check.
 *
 * The installation rules run in the order of `getCredentialForProject`, so both
 * give the same code for the same project.
 */
export async function checkProjectGithubAccess(projectId: string): Promise<ProjectAccessResult> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      userId: true,
      repoType: true,
      repoPath: true,
      githubRepoId: true,
      disconnectedAt: true,
      disconnectReason: true,
      installation: {
        select: {
          installationId: true,
          userId: true,
          suspendedAt: true,
          deletedAt: true,
        },
      },
    },
  });
  if (!project || project.repoType !== "github_app") return { ok: true };

  const disconnectReason = effectiveDisconnectReason(project);
  if (disconnectReason !== null) return refused("source_disconnected", disconnectReason);
  const { installation } = project;
  if (!installation || installation.deletedAt) {
    return refused("source_disconnected", ProjectDisconnectReason.INSTALLATION_REMOVED);
  }
  // Before the suspension: the project owner cannot unsuspend an installation
  // of another user, only change the source.
  if (installation.userId !== project.userId) return refused("installation_not_owned");
  if (installation.suspendedAt) return refused("installation_suspended");
  // Without a stored id, no repository at the path can be the project's repository.
  if (project.githubRepoId === null) return refused("github_repo_changed");

  const result = await verifyRepoAccess({
    userId: project.userId,
    installationId: installation.installationId,
    installationScope: { kind: "repository", repositoryId: project.githubRepoId },
    repoPath: project.repoPath,
    expectedRepoId: project.githubRepoId,
    projectId,
  });
  return result.ok ? { ok: true } : result;
}

/**
 * The access check for a new source: a project being created, or the source a
 * project changes to. Only the candidate installation counts, so a disconnected
 * old source does not stop the repair. Without `expectedRepoId`, the id GitHub
 * gives for the path becomes `repoId`.
 */
export async function checkCandidateGithubAccess(input: {
  userId: string;
  installationDbId: string;
  repoPath: string;
  expectedRepoId?: bigint;
}): Promise<CandidateAccessResult> {
  const installation = await prisma.githubInstallation.findFirst({
    where: { id: input.installationDbId, userId: input.userId, deletedAt: null },
    select: { installationId: true, suspendedAt: true },
  });
  if (!installation) return refused("installation_not_owned");
  if (installation.suspendedAt) return refused("installation_suspended");

  // The installation has not vouched for a repository id yet: its token covers
  // the installation, read-only, and the check compares the id it reads.
  return verifyRepoAccess({
    userId: input.userId,
    installationId: installation.installationId,
    installationScope: { kind: "installation" },
    repoPath: input.repoPath,
    expectedRepoId: input.expectedRepoId,
  });
}

/** The route answer for a failed check: `{ error: code, reason? }`, 409 or 503. */
export function githubAccessErrorResponse(failure: GithubAccessFailure): NextResponse {
  if (failure.status === 503) return serviceUnavailable(failure.code);
  return conflict(failure.code, failure.reason ? { reason: failure.reason } : undefined);
}
