import { mkdir, access, rm, statfs } from "fs/promises";
import { simpleGit, type SimpleGit } from "simple-git";
import {
  CREDENTIAL_HELPER_CONFIG_KEY,
  TOKEN_ENV_NAMES,
  gitEnvironment,
  runGitInGroup,
} from "@/lib/github/git-process";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { log } from "@/lib/logger";
import { GITHUB_TOKEN_PREFIXES } from "@/lib/audit/secret-redaction";
import { credentialPrefixForLog } from "@/lib/crypto/token-encryption";
import { withInstallationAuth } from "@/lib/github/app-client";
import { CloneMissingError, RemoteBranchNotFoundError } from "@/lib/github/errors";
import { discardCloneTemps, ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { getRedisConnection } from "@/lib/queue/client";
import { getCloneBaseDir, getGithubCloneDir } from "@/lib/repo/base-dir";
import { canHoldSymlinks, getFsWorkingCopyPath, isOnOtherBranch } from "@/lib/repo/fs-working-copy";
import { readRepoRootHeadSha } from "@/lib/repo/git-head";
import { isGithubRepoType } from "@/lib/schemas/project";

// Keep clone and fetch below the watchdog's 10-minute stale window. An
// inactivity timeout alone is never reached by a trickling network call.
const CLONE_TIMEOUT_MS = 10 * 60 * 1000;
export const CLONE_WALL_CLOCK_DEADLINE_MS = 9 * 60 * 1000;
// Hard repo-size cap (2 GB, in KB) applied to the App clone
// path (the PAT path is guarded at project-create time in /api/projects).
export const MAX_CLONE_SIZE_KB = 2 * 1024 * 1024;
// Pre-clone disk-space guard. Require free space ≥
// (reported repo size × 3) + 200 MB headroom. The ×3 covers working tree + git
// objects + index on a depth-1 single-branch clone; the headroom is fixed slack.
const DISK_SIZE_MULTIPLIER = 3;
const DISK_HEADROOM_BYTES = 200 * 1024 * 1024;

/** Thrown when the clone base dir lacks free space for the reported repo size. */
export class DiskSpaceError extends Error {
  readonly publicMessage = this.message;

  constructor(
    public readonly requiredBytes: number,
    public readonly availableBytes: number
  ) {
    super(
      `disk_full: clone needs ~${Math.ceil(requiredBytes / 1_048_576)} MB free but only ${Math.floor(
        availableBytes / 1_048_576
      )} MB available`
    );
    this.name = "DiskSpaceError";
  }
}

/**
 * Fail fast before a clone fills the worker disk. Ensures the clone
 * base dir exists, then `statfs` its free space and requires it to cover the
 * reported repo size × 3 plus fixed headroom. Throws `DiskSpaceError` otherwise.
 */
export async function checkDiskSpace(
  repoSizeKb: number,
  cloneBaseDir: string
): Promise<void> {
  await mkdir(cloneBaseDir, { recursive: true });
  const stats = await statfs(cloneBaseDir);
  const availableBytes = stats.bavail * stats.bsize;
  const requiredBytes = repoSizeKb * 1024 * DISK_SIZE_MULTIPLIER + DISK_HEADROOM_BYTES;
  if (availableBytes < requiredBytes) {
    throw new DiskSpaceError(requiredBytes, availableBytes);
  }
}
// Advisory Redis marker recording that a clone for
// (projectId, headSha) was materialized. Lets any worker stay stateless — it
// re-clones on a missing local path regardless — while skipping a redundant
// re-clone when both the marker and the local path are present. 7-day TTL; the
// janitor (retention sweep) clears markers when it deletes the clone dir.
const CLONE_MARKER_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface RepoIdentity {
  id: string;
  repoType: string;
  repoPath: string;
}

export { getCloneBaseDir } from "@/lib/repo/base-dir";

export async function ensureCloneBaseDir(): Promise<string> {
  const dir = getCloneBaseDir();
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * The local directory every consumer reads. GitHub projects: the managed clone.
 * Filesystem projects: the writable working copy, never the source
 * itself — the source may be a read-only mount and stays untouched.
 */
export function resolveLocalPath(project: RepoIdentity): string {
  return isGithubRepoType(project.repoType)
    ? getGithubCloneDir(project.id)
    : getFsWorkingCopyPath(project.id);
}

function cloneMarkerKey(projectId: string, headSha: string): string {
  return `clone:${projectId}:${headSha}`;
}

/** Record that a clone for (projectId, headSha) was materialized. Best-effort. */
export async function setCloneMarker(projectId: string, headSha: string): Promise<void> {
  try {
    await withTimeout(getRedisConnection().set(
      cloneMarkerKey(projectId, headSha),
      "1",
      "EX",
      CLONE_MARKER_TTL_SECONDS
    ), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("[RepoManager] Failed to set clone marker", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Whether a clone marker exists for (projectId, headSha). Soft-fail: a Redis outage
 * returns `false` so the caller re-clones (fail-safe — never skip a needed clone).
 */
export async function checkCloneMarker(projectId: string, headSha: string): Promise<boolean> {
  try {
    return (await withTimeout(getRedisConnection().exists(cloneMarkerKey(projectId, headSha)), REDIS_TIMEOUT_MS)) === 1;
  } catch (error) {
    log.warn("[RepoManager] Clone marker check failed; will re-clone", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Drop a clone marker (used by the retention janitor when it removes a clone dir). */
export async function clearCloneMarker(projectId: string, headSha: string): Promise<void> {
  try {
    await withTimeout(getRedisConnection().del(cloneMarkerKey(projectId, headSha)), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("[RepoManager] Failed to clear clone marker", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// No clone holds a symlink: a committed link to a host file would make that
// file look like a repository file to every reader. With this setting git
// writes each link as a plain file that holds the link target.
export const SYMLINKS_CONFIG_KEY = "core.symlinks";

/**
 * Whether a github project has a usable local clone on this host. A clone
 * without `core.symlinks=false` is from before that setting and can hold
 * symlinks, which a fetch does not rewrite. It counts as missing: the next
 * clone replaces it, or `ensureSafeClone` does before the first read.
 */
export async function localCloneExists(
  projectId: string,
  signal: AbortSignal = new AbortController().signal
): Promise<boolean> {
  const target = getGithubCloneDir(projectId);
  const exists = await pathExists(target);
  signal.throwIfAborted();
  return exists && !(await canHoldSymlinks(target, signal, { requireGit: true }));
}

/** Read the HEAD sha of a local clone; `null` if it is not a repo root or has no commit. */
export async function readLocalHeadSha(repoPath: string, signal?: AbortSignal): Promise<string | null> {
  return readRepoRootHeadSha(repoPath, signal);
}

/**
 * Remove the managed clone directory for a project (retention janitor).
 * Only touches the managed clone and its temporary siblings under the clone
 * base. Returns whether an installed directory existed.
 */
export async function removeLocalClone(projectId: string): Promise<boolean> {
  const target = getGithubCloneDir(projectId);
  await discardCloneTemps(projectId, "github");
  if (!(await pathExists(target))) return false;
  await rm(target, { recursive: true, force: true });
  log.info("[RepoManager] Removed clone directory (retention)", { projectId });
  return true;
}

/**
 * Clear all clone markers for a project (`clone:{projectId}:*`) via SCAN (never
 * KEYS, which would block Redis). Best-effort; markers also self-expire via TTL.
 */
export async function clearProjectCloneMarkers(projectId: string): Promise<void> {
  try {
    const redis = getRedisConnection();
    const pattern = `clone:${projectId}:*`;
    const keys: string[] = [];
    let cursor = "0";
    do {
      const [next, batch] = await withTimeout(redis.scan(cursor, "MATCH", pattern, "COUNT", 100), REDIS_TIMEOUT_MS);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");
    if (keys.length > 0) await withTimeout(redis.del(...keys), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("[RepoManager] Failed to clear project clone markers", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The simple-git instance for ls-remote. Clone and fetch use the same
 * environment through runGitInGroup so they can stop their writers. With a
 * token, git gets the process environment (without the variables simple-git
 * guards, as for every other instance) plus the token variables: the header,
 * no credential helper, no prompt. Without a token it is a plain instance.
 * Local commands use a plain `simpleGit`.
 */
export function networkGit(
  baseDir: string | undefined,
  token: string | undefined,
  signal?: AbortSignal
): SimpleGit {
  const options = {
    ...(baseDir ? { baseDir } : {}),
    timeout: { block: CLONE_TIMEOUT_MS },
    ...(signal ? { abort: signal } : {}),
  };
  if (!token) return simpleGit(options);

  return simpleGit({
    ...options,
    allowEnvironment: TOKEN_ENV_NAMES,
    allowConfig: [CREDENTIAL_HELPER_CONFIG_KEY, SYMLINKS_CONFIG_KEY],
  }).env(gitEnvironment(token));
}

// Abort the work at the deadline, but never race past shutdown and release
// the checkout while the command can still write it.
async function runWithCloneDeadline(
  external: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<void>
): Promise<void> {
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(
    new Error(`Git exceeded the ${CLONE_WALL_CLOCK_DEADLINE_MS / 60_000}-minute wall-clock deadline`)
  ), CLONE_WALL_CLOCK_DEADLINE_MS);
  try {
    await run(signal);
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve a repository's size (KB) and its GitHub id via the App installation's
 * Octokit, routed through `withInstallationAuth` so a stale installation token is
 * re-minted on a 401. Used by the clone worker before any git operation: the size
 * feeds the 2 GB guard on the App path, and the id is compared with the stored
 * `githubRepoId`. The id at the path is what this call checks, so the token
 * covers the installation, read-only (`metadata: read`).
 */
export async function getRepoSizeKb(
  installationId: bigint | number | string,
  owner: string,
  repo: string
): Promise<{ sizeKb: number; id: bigint }> {
  return withInstallationAuth(installationId, { kind: "installation" }, async (octokit) => {
    const { data } = await octokit.repos.get({ owner, repo });
    return { sizeKb: data.size ?? 0, id: BigInt(data.id) };
  });
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export interface CloneOptions {
  projectId: string;
  url: string;
  branch: string;
  pat: string;
  signal?: AbortSignal;
}

export async function cloneRepo(opts: CloneOptions): Promise<void> {
  opts.signal?.throwIfAborted();
  const target = getGithubCloneDir(opts.projectId);
  const cwd = await ensureCloneBaseDir();

  if (await pathExists(target)) {
    opts.signal?.throwIfAborted();
    log.warn("[RepoManager] Existing clone path found, removing before fresh clone", {
      projectId: opts.projectId,
    });
    await rm(target, { recursive: true, force: true });
  }

  const started = Date.now();

  log.info("[RepoManager] Starting clone", {
    projectId: opts.projectId,
    url: opts.url,
    branch: opts.branch,
    credentialPrefix: credentialPrefixForLog(opts.pat),
  });

  // The URL is plain, so the clone's origin never holds the token, not even
  // when the clone fails halfway. `--config` writes the symlink setting into the
  // clone's own config, so every later fetch and checkout keeps it.
  opts.signal?.throwIfAborted();
  try {
    await runWithCloneDeadline(opts.signal, async (signal) => {
      await runGitInGroup([
        "clone",
        "--depth=1",
        "--single-branch",
        "--config",
        `${SYMLINKS_CONFIG_KEY}=false`,
        "--branch",
        opts.branch,
        "--",
        opts.url,
        target,
      ], { cwd, signal, token: opts.pat });
      if (await canHoldSymlinks(target, signal, { requireGit: true })) {
        throw new Error("The new clone can hold symlinks");
      }
    });
  } catch (error) {
    // A failed or canceled clone can leave a partial checkout that passes
    // the local config probe. Only remove it once all writers have stopped.
    await rm(target, { recursive: true, force: true }).catch((cleanupError) => {
      log.warn("[RepoManager] Could not remove partial clone", {
        projectId: opts.projectId,
        code: (cleanupError as NodeJS.ErrnoException).code,
      });
    });
    opts.signal?.throwIfAborted();
    const msg = error instanceof Error ? sanitize(error.message) : String(error);
    log.error("[RepoManager] Clone failed", { projectId: opts.projectId, error: msg });
    throw networkCommandError(msg);
  }

  log.info("[RepoManager] Clone completed", {
    projectId: opts.projectId,
    branch: opts.branch,
    durationMs: Date.now() - started,
  });
}

export type FetchOptions = CloneOptions;

export async function fetchLatest(opts: FetchOptions): Promise<void> {
  const target = getGithubCloneDir(opts.projectId);
  if (!(await localCloneExists(opts.projectId, opts.signal))) {
    throw new CloneMissingError();
  }
  return fetchChecked(target, opts);
}

type ProjectFetchOptions = Omit<FetchOptions, "pat"> & { repoType: string } & (
  | { pat: string }
  | { getTokenIfSwitching: () => Promise<string> }
);

/**
 * A project fetch can rebuild an old clone. Only a branch switch defers
 * credentials until after the branch probe. Both paths check the tree once.
 */
export async function fetchProjectBranch(opts: ProjectFetchOptions): Promise<void> {
  const { projectId, repoType, url, branch, signal } = opts;
  if (!isGithubRepoType(repoType)) throw new CloneMissingError();
  const target = getGithubCloneDir(projectId);
  const exists = await ensureSafeClone({ id: projectId, repoType, repoPath: url }, signal);
  if (!exists) {
    if ("getTokenIfSwitching" in opts) return;
    throw new CloneMissingError();
  }
  if ("getTokenIfSwitching" in opts && !(await isOnOtherBranch(target, branch, signal))) return;
  const pat = "pat" in opts ? opts.pat : await opts.getTokenIfSwitching();
  return fetchChecked(target, { projectId, url, branch, signal, pat });
}

/** Both public entry points validate the checkout before reaching this step. */
async function fetchChecked(target: string, opts: FetchOptions): Promise<void> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const started = Date.now();

  log.info("[RepoManager] Fetching latest", {
    projectId: opts.projectId,
    branch: opts.branch,
  });

  try {
    // An older clone may still hold a token in its origin URL. Setting the
    // plain URL on every fetch removes it.
    await runWithCloneDeadline(signal, async (networkSignal) => {
      await runGitInGroup(["remote", "set-url", "origin", opts.url], {
        cwd: target, signal: networkSignal,
      });
      await runGitInGroup(["fetch", opts.url, "--depth=1", "--", opts.branch], {
        cwd: target, signal: networkSignal, token: opts.pat,
      });
    });
    // An external cancel must not cut an in-place checkout in half. Once it
    // starts, hold the checkout until git finishes or hits its own limit.
    signal?.throwIfAborted();
    await runGitInGroup(
      ["-c", `${SYMLINKS_CONFIG_KEY}=false`, "checkout", "-B", opts.branch, "FETCH_HEAD"],
      { cwd: target, signal: AbortSignal.timeout(CLONE_TIMEOUT_MS) }
    );
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    const msg = error instanceof Error ? sanitize(error.message) : String(error);
    log.error("[RepoManager] Fetch failed", { projectId: opts.projectId, error: msg });
    if (/couldn't find remote ref/i.test(msg)) throw new RemoteBranchNotFoundError(opts.branch);
    throw networkCommandError(msg);
  }

  log.info("[RepoManager] Fetch completed", {
    projectId: opts.projectId,
    branch: opts.branch,
    durationMs: Date.now() - started,
  });
}

export interface ListBranchesOptions {
  url: string;
  pat: string;
  // Kills git when it aborts.
  signal?: AbortSignal;
}

export async function listRemoteBranches(
  opts: ListBranchesOptions
): Promise<string[]> {
  try {
    const raw = await networkGit(undefined, opts.pat, opts.signal).listRemote([
      "--heads",
      opts.url,
    ]);
    const branches = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const parts = line.split(/\s+/);
        return parts[1]?.replace(/^refs\/heads\//, "") ?? "";
      })
      .filter(Boolean);
    branches.sort((a, b) => a.localeCompare(b));
    return branches;
  } catch (error) {
    const msg = error instanceof Error ? sanitize(error.message) : String(error);
    throw networkCommandError(msg);
  }
}

// A GitHub token of any kind in a git error message: the prefix stays, the
// rest is masked.
const GITHUB_TOKEN_IN_MESSAGE = new RegExp(
  `(${GITHUB_TOKEN_PREFIXES.join("|")})[A-Za-z0-9_]+`,
  "g"
);

function sanitize(message: string): string {
  return message
    .replace(/x-access-token:[^@\s]+@/g, "x-access-token:***@")
    .replace(GITHUB_TOKEN_IN_MESSAGE, "$1***");
}

// git's words for a token GitHub refused. The token is a header and no helper
// or prompt may supply a login, so git stops at the login it cannot read; a
// login it did send and GitHub refused reads "Authentication failed".
const TOKEN_REFUSED_IN_MESSAGE =
  /could not read (?:Username|Password) for '[^']*': terminal prompts disabled|Authentication failed for /;

// The run page and the clone error show this text, so it says what to do.
const TOKEN_REFUSED_MESSAGE =
  "GitHub rejected the token for this repository. For a personal access token, save a new one in Settings. For the GitHub App, check on GitHub that it can still read the repository.";

/** The error a failed network command throws: a refused token gets a plain sentence. */
function networkCommandError(message: string): Error {
  return new Error(TOKEN_REFUSED_IN_MESSAGE.test(message) ? TOKEN_REFUSED_MESSAGE : message);
}
