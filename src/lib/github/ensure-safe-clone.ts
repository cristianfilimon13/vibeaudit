/**
 * The first use of a managed clone, or of a filesystem working copy, that an
 * older release made.
 *
 * Such a clone has no `core.symlinks=false`, so its committed links are real
 * symlinks, and a link to a host file reads like a repository file. A READY
 * project skips the clone phase, so nothing else replaces that clone. The
 * working copy of a filesystem project has the same problem: a graph retry, a
 * prompt job with no run and a job queued before the upgrade all skip its
 * refresh. Every consumer calls `ensureSafeClone` before it opens the clone or
 * the copy. Even a correctly configured clone can have an untracked link,
 * so every reuse checks the tree.
 *
 * The clone is built again from what it holds, not from GitHub or the source
 * folder: a consumer that reads it without a fetch needs the same commit or the
 * same files, and it has no credential. Nothing of an old git work tree or of
 * its config is kept.
 *
 * Callers hold the project lock through inspection, the rebuild and its
 * eventual use. The swap additionally checks the identity of the original
 * directory before replacing it.
 */
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, readdir, rename, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readGitInGroup, runGitInGroup } from "@/lib/github/git-process";

import {
  checkDiskSpace,
  CLONE_WALL_CLOCK_DEADLINE_MS,
  getCloneBaseDir,
  localCloneExists,
  SYMLINKS_CONFIG_KEY,
  type RepoIdentity,
} from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";
import { getGithubCloneDir } from "@/lib/repo/base-dir";
import {
  canHoldSymlinks,
  checkSourceAllowed,
  copyDirectory,
  getFsWorkingCopyPath,
  isGitWorkingCopy,
} from "@/lib/repo/fs-working-copy";
import { readRepoRootHeadSha } from "@/lib/repo/git-head";
import { isGithubRepoType } from "@/lib/schemas/project";
import { FS_WORKING_COPY_DEADLINE_MS } from "@/lib/watchdog-constants";

// Allow teardown after the deadline before treating a temp dir as abandoned.
const DEADLINE_MARGIN_MS = 60 * 1000;
const SWAP_RETRY_DELAY_MS = 50;

/**
 * The old clone could not be replaced, so nothing may read it. The run page and
 * the routes show this message: it names no server path. The detail is in the
 * log and in `cause`.
 */
export class CloneRebuildError extends Error {
  readonly code = "clone_rebuild_failed";
  readonly publicMessage = this.message;

  constructor(options?: { cause?: unknown }) {
    super(
      "Couldn't rebuild the server's copy of this repository, so nothing was read from it. Check the free disk space and the log of the server, then try again.",
      options
    );
    this.name = "CloneRebuildError";
  }
}

type Limits = { signal: AbortSignal };

/** A GitHub clone or a filesystem working copy, as the rebuild sees it. */
type ManagedCopy = {
  target: string;
  deadlineMs: number;
  /** False too for a missing copy. */
  isSafe: (signal: AbortSignal) => Promise<boolean>;
  /** Writes what `target` holds into the empty folder `fresh`, each link as text. */
  build: (fresh: string, limits: Limits) => Promise<void>;
};

/**
 * Makes sure that a project's clone or working copy holds no symlink before a
 * caller reads it. Returns false only for a missing copy, which each caller
 * reports its own way. Throws `CloneRebuildError` when the old one cannot be
 * replaced, and the reason of `signal` when the caller stops it.
 */
export async function ensureSafeClone(
  project: RepoIdentity,
  signal?: AbortSignal,
  options: { deadlineMs?: number } = {}
): Promise<boolean> {
  const copy = managedCopyOf(project);
  const started = Date.now();
  const deadlineMs = options.deadlineMs ?? copy.deadlineMs;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  const limits: Limits = {
    signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
  };

  let rebuilding = false;
  try {
    limits.signal.throwIfAborted();
    const exists = await recoverIfMissing(copy.target, limits.signal);
    limits.signal.throwIfAborted();
    if (!exists) return false;
    // A crash after installation can leave a whole checkout behind. Clean
    // it up even if no rebuild is needed, and before checking free space.
    await removeStaleTemps(copy.target, copy.deadlineMs + DEADLINE_MARGIN_MS, limits.signal);
    const safe = await copy.isSafe(limits.signal);
    limits.signal.throwIfAborted();
    if (safe) return true;
    rebuilding = true;
    log.info("[SafeClone] Rebuilding a clone made by an older release", { projectId: project.id });
    await rebuild(copy, limits);
    limits.signal.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    // Another caller may have installed its copy first. A failed second
    // probe cannot prove that, and must not hide the original failure.
    const recovered =
      rebuilding && !limits.signal.aborted && (await copy.isSafe(limits.signal).catch(() => false));
    signal?.throwIfAborted();
    const detail = deadline.signal.aborted
      ? `the rebuild did not finish before its ${deadlineMs} ms deadline`
      : error instanceof Error
        ? error.message
        : String(error);
    if (recovered && !limits.signal.aborted) {
      log.warn("[SafeClone] Rebuild failed, but the clone in place is safe", {
        projectId: project.id,
        error: detail,
      });
      return true;
    }
    log.error("[SafeClone] Rebuild failed", { projectId: project.id, error: detail });
    throw new CloneRebuildError({ cause: error });
  } finally {
    clearTimeout(timer);
  }

  log.info("[SafeClone] Rebuild completed", {
    projectId: project.id,
    durationMs: Date.now() - started,
  });
  return true;
}

// Each deadline is the one of the first clone or copy: the rebuild runs in the
// same phases, and the watchdog queues a phase again when it takes longer.
function managedCopyOf(project: RepoIdentity): ManagedCopy {
  if (isGithubRepoType(project.repoType)) {
    const target = getGithubCloneDir(project.id);
    return {
      target,
      deadlineMs: CLONE_WALL_CLOCK_DEADLINE_MS,
      isSafe: (signal) => localCloneExists(project.id, signal),
      build: (fresh, limits) =>
        cloneCommit({ target, fresh, origin: project.repoPath, shallow: true }, limits),
    };
  }

  const target = getFsWorkingCopyPath(project.id);
  return {
    target,
    deadlineMs: FS_WORKING_COPY_DEADLINE_MS,
    isSafe: async (signal) =>
      (await pathExists(target)) && !(await canHoldSymlinks(target, signal)),
    build: async (fresh, limits) => {
      // Every build of a working copy checks the source, also this one, which
      // does not read it: the copy holds the files of that folder.
      await checkSourceAllowed(project.repoPath);
      if (await isGitWorkingCopy(target)) {
        // A copy of a git source has the history of its branch: no `--depth`.
        await cloneCommit({ target, fresh, origin: project.repoPath, shallow: false }, limits);
      } else {
        await copyDirectory({
          projectId: project.id,
          from: target,
          to: fresh,
          sourceMayChange: false,
          signal: limits.signal,
        });
      }
    },
  };
}

/** Builds the new copy in a temp dir beside `target`, then swaps it in. */
async function rebuild(copy: ManagedCopy, limits: Limits): Promise<void> {
  const { target } = copy;
  limits.signal.throwIfAborted();
  // The free-space floor of every clone. A rebuild that fills the disk anyway
  // fails, and the old clone stays.
  await checkDiskSpace(0, getCloneBaseDir());

  const fresh = await mkdtemp(join(dirname(target), tempPrefix(target)));
  let original: FileHandle | undefined;
  try {
    // Pin the inode until the swap finishes. It cannot be recycled after a
    // concurrent upgrader removes the old checkout.
    original = await open(target, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const identity = await original.stat({ bigint: true });
    await copy.build(fresh, limits);
    limits.signal.throwIfAborted();
    if (await canHoldSymlinks(fresh, limits.signal)) {
      throw new Error("the rebuilt working copy can hold symlinks");
    }
    await swapInto(fresh, copy, limits.signal, identity);
  } finally {
    await original?.close();
    // A no-op after the swap. Git writers have stopped before cleanup.
    await rm(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Clones the commit that `target` has checked out, and checks the result. */
async function cloneCommit(
  { target, fresh, origin, shallow }: { target: string; fresh: string; origin: string; shallow: boolean },
  { signal }: Limits
): Promise<void> {
  const write = (cwd: string, args: string[]) =>
    runGitInGroup(["-c", `${SYMLINKS_CONFIG_KEY}=false`, ...args], { cwd, signal });

  const headSha = await readRepoRootHeadSha(target, signal);
  if (!headSha) throw new Error("the old clone has no readable HEAD commit");

  // `--no-local` sends the objects through git's own transport: no file of
  // the old clone is linked or copied. HEAD decides the branch, so the new
  // clone is on the branch of the old one.
  await write(dirname(fresh), [
    "clone",
    "--no-local",
    ...(shallow ? ["--depth=1"] : []),
    "--single-branch",
    "--config",
    `${SYMLINKS_CONFIG_KEY}=false`,
    "--",
    target,
    fresh,
  ]);
  if (shallow) {
    // A GitHub re-check can leave the main branch behind as a local ref.
    // Restore the other tips from the old clone while origin is still local.
    // Exclude the current branch so the fetch cannot move the checkout.
    const current = (await readGitInGroup(["branch", "--show-current"], { cwd: fresh, signal })).trim();
    // Git exits 1 when the exclusion leaves no refs to fetch. Two refs
    // suffice to decide whether any branch remains after excluding HEAD.
    const tips = await readGitInGroup(
      ["for-each-ref", "--count=2", "--format=%(refname)", "refs/heads/"],
      { cwd: target, signal }
    );
    if (tips.split("\n").some((tip) => tip && tip !== `refs/heads/${current}`)) {
      await write(fresh, [
        "fetch",
        "--depth=1",
        "--no-tags",
        "--no-write-fetch-head",
        "--",
        target,
        "refs/heads/*:refs/heads/*",
        ...(current ? [`^refs/heads/${current}`] : []),
      ]);
    }
  }
  await write(fresh, ["remote", "set-url", "origin", origin]);
  if ((await readRepoRootHeadSha(fresh, signal)) !== headSha) {
    throw new Error(`the new clone is not at commit ${headSha} of the old one`);
  }
}

async function swapInto(
  fresh: string,
  copy: ManagedCopy,
  signal: AbortSignal,
  identity: BigIntStats,
  retryRestored = true
): Promise<void> {
  const { target, isSafe } = copy;
  // Another caller finished first: its clone holds the same content.
  const safe = await isSafe(signal);
  signal.throwIfAborted();
  if (safe) return;

  const old = `${fresh}.old`;
  try {
    await rename(target, old);
  } catch (error) {
    // Never install into a gap left by another swap or intentional deletion.
    if (isMissing(error) && retryRestored && (await recoverIfMissing(target, signal))) {
      return swapInto(fresh, copy, signal, identity, false);
    }
    throw error;
  }
  try {
    // The safety check and rename are separate operations. A winner may
    // already have fetched a newer commit between them. Restore its directory
    // unchanged and let the outer safety probe decide whether it can be used.
    const moved = await lstat(old, { bigint: true });
    if (moved.dev !== identity.dev || moved.ino !== identity.ino) {
      throw new Error("the checkout changed during the rebuild");
    }
    signal.throwIfAborted();
    await rename(fresh, target);
  } catch (error) {
    // Put the old clone back, so a later use can try again, unless another
    // caller's clone is there now.
    if (!(await pathExists(target))) {
      await rename(old, target);
    } else if (retryRestored && !(await pathExists(old))) {
      // A reader rolled back our slow swap. Recheck its copy and retry once.
      return swapInto(fresh, copy, signal, identity, false);
    } else {
      await rm(old, { recursive: true, force: true });
    }
    throw error;
  }
  await rm(old, { recursive: true, force: true });
}

function tempPrefix(target: string): string {
  // A project id has no dot, so this name is never the clone of a project.
  return `.${basename(target)}.tmp-`;
}

/**
 * A missing target can mean a rebuild has just moved the old snapshot aside.
 * Give the paired rename a chance to finish, then roll back an interrupted
 * swap. Only the original directory is recoverable: a temp tree might be
 * incomplete. The caller checks the recovered copy like any other.
 */
async function recoverIfMissing(target: string, signal: AbortSignal): Promise<boolean> {
  if (await pathExists(target)) return true;
  const backups = (await cloneTemps(target)).filter((path) => path.endsWith(".old"));
  if (!backups.length) return pathExists(target);
  await delay(SWAP_RETRY_DELAY_MS, undefined, { signal });
  if (await pathExists(target)) return true;
  if (backups.length > 1) throw new Error("cannot identify the original snapshot");
  const backup = backups[0];
  try {
    if (!(await pathExists(backup))) throw new Error("the original snapshot disappeared");
    signal.throwIfAborted();
    await rename(backup, target);
  } catch (error) {
    // A concurrent caller may have installed its copy or restored the backup.
    if (!(await pathExists(target))) throw error;
  }
  return true;
}

async function cloneTemps(target: string): Promise<string[]> {
  const parent = dirname(target);
  const prefix = tempPrefix(target);
  try {
    return (await readdir(parent))
      .filter((name) => name.startsWith(prefix))
      .map((name) => join(parent, name));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Retention holds the project lock. Remove both interrupted builds and
 * backups before deleting the installed copy so nothing can revive it. */
export async function discardCloneTemps(projectId: string, source: "github" | "filesystem"): Promise<void> {
  const target = source === "github" ? getGithubCloneDir(projectId) : getFsWorkingCopyPath(projectId);
  for (const path of await cloneTemps(target)) {
    await rm(path, { recursive: true, force: true });
  }
}

/**
 * Removes what a rebuild of this clone left behind when its process died. A
 * younger temp dir may belong to a rebuild that still runs.
 */
async function removeStaleTemps(target: string, maxAgeMs: number, signal: AbortSignal): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  for (const path of await cloneTemps(target)) {
    signal.throwIfAborted();
    try {
      if ((await lstat(path)).mtimeMs >= cutoff) continue;
      // A rename preserves the mtime of an old clone. During the gap this
      // can be the only copy even when the directory is months old.
      if (path.endsWith(".old") && !(await pathExists(target))) continue;
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    await rm(path, { recursive: true, force: true });
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error("invalid clone directory");
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
  );
}
