import { getCredentialForProject } from "@/lib/github/credentials";
import { ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { SourceDisconnectedError } from "@/lib/github/errors";
import { fetchProjectBranch, type RepoIdentity } from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";
import { raceAbort } from "@/lib/race-abort";
import { isGithubRepoType } from "@/lib/schemas/project";

/**
 * Brings a GitHub project's managed clone to the last commit of `branch`. A
 * filesystem project has no remote to fetch: its working copy is refreshed from
 * the source (`materializeFsWorkingCopy`). A clone that can hold symlinks is
 * rebuilt before the fetch, which would leave them in place.
 *
 * A project has one clone, and the fetch changes it in place. The caller makes
 * sure that no audit of the project reads it at the same time. `signal` stops the
 * fetch when the caller loses that right, also while the credential lookup waits.
 */
export async function fetchLatestForProject(
  project: { id: string; repoType: string; repoPath: string },
  branch: string,
  meta: Record<string, unknown>,
  signal?: AbortSignal
): Promise<void> {
  if (!isGithubRepoType(project.repoType)) return;

  const pat = await getToken(project, branch, meta, signal);
  await fetchProjectBranch({
    projectId: project.id,
    repoType: project.repoType,
    url: project.repoPath,
    branch,
    pat,
    signal,
  });
}

async function getToken(
  project: RepoIdentity,
  branch: string,
  meta: Record<string, unknown>,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const lookup = getCredentialForProject(project.id);
  const credential = await (signal ? raceAbort(lookup, signal) : lookup);
  signal?.throwIfAborted();
  // The source changed since the caller loaded it. Never hand the caller
  // the stale GitHub checkout as though we had fetched it.
  if (credential.kind === "fs") {
    throw new SourceDisconnectedError(project.id, "source_disconnected");
  }
  if (credential.kind === "disconnected") {
    throw new SourceDisconnectedError(project.id, credential.reason);
  }

  log.info("[RepoFetch] Fetching latest for remote project", {
    ...meta,
    projectId: project.id,
    branch,
    credentialKind: credential.kind,
  });
  return credential.token;
}

/**
 * Moves a GitHub project's managed clone to `branch` when it is on another one:
 * the clone stays on the branch of the last run, re-audit or re-check. A clone
 * already on `branch` is left alone, so the caller pays no fetch; only a clone
 * that can hold symlinks is rebuilt first, at its own commit. The same goes for
 * the working copy of a filesystem project. Its branch needs no check here: the
 * clone phase of the run built it. A missing clone is left to the caller's own
 * read. `signal` stops the rebuild, branch probe and fetch.
 */
export async function ensureCloneOnBranch(
  project: { id: string; repoType: string; repoPath: string },
  branch: string,
  meta: Record<string, unknown>,
  signal?: AbortSignal
): Promise<void> {
  if (!isGithubRepoType(project.repoType)) {
    await ensureSafeClone(project, signal);
    return;
  }
  await fetchProjectBranch({
    projectId: project.id,
    repoType: project.repoType,
    url: project.repoPath,
    branch,
    signal,
    getTokenIfSwitching: () => getToken(project, branch, meta, signal),
  });
}
