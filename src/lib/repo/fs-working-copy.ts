/**
 * The working copy of a filesystem project.
 *
 * A filesystem project's source can be mounted read-only (self-hosted Docker).
 * Nothing writes to the source: the branch checkout and every CLI call run in
 * a separate, writable copy at `<CLONE_BASE_DIR>/fs/<projectId>`.
 * `resolveLocalPath` returns that path for filesystem projects, so every
 * consumer reads the copy. The code graph is not in the copy: its store is at
 * `<CLONE_BASE_DIR>/graphs/<projectId>`, so a refresh keeps nothing of the old
 * copy.
 *
 * - Git source (`<source>/.git` exists): the copy is a clone of the project's
 *   branch. The audit sees the COMMITTED state of that branch, whatever the
 *   source has checked out and whatever it has uncommitted.
 * - Non-git source: a full recursive copy, without `node_modules/` and `.git/`.
 *
 * The copy holds no symlink. A link to a host file would make that file look
 * like a project file to every reader, so each link of the source becomes a
 * plain file that holds the link's target. A copy that an older release made
 * can still hold symlinks. A refresh builds it again from the source. A reader
 * that does not refresh calls `ensureSafeClone`, which builds it again from the
 * old copy, so the reader still gets the same commit or the same files.
 *
 * Refresh (`materializeFsWorkingCopy`): the repo-clone worker on every run
 * (phase `PREPARING_CLONE`), a re-check (`runs/[id]/rescan`) and a
 * single-domain re-audit (`runSingleDomain`), every time. `ensureFsWorkingCopy`
 * (detect-phases, generate-one, the admin's refinement rerun) refreshes only a
 * copy that is missing or on another branch. A copy
 * stops at `FS_WORKING_COPY_DEADLINE_MS`. There is no fallback: a missing branch
 * or an unreadable source fails the operation. Both functions first run the
 * project-creation guard again (`assertFilesystemRepoAllowed`), so a source that
 * left `FS_PROJECT_ROOT`, or filesystem projects turned off, also fails it, even
 * when a copy exists.
 *
 * Workers, web routes and the retention sweep take the project lock before
 * touching its copy. A cancellable refresh builds a separate tree so an
 * interrupted operation leaves the previous checkout usable.
 *
 * Note: this module and `@/lib/github/repo-manager` import each other
 * (`getCloneBaseDir` here, `getFsWorkingCopyPath` there), and so do this module
 * and `@/lib/github/ensure-safe-clone`. Each side only calls the other at
 * runtime, never at module evaluation, so the cycles are safe.
 */
import { constants, type Dirent } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  assertFilesystemRepoAllowed,
  FilesystemDisabledError,
  FilesystemRootError,
} from "@/lib/audit/tools/path-guard";
import { readGitInGroup, runGitInGroup } from "@/lib/github/git-process";
import { CloneRebuildError, ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import {
  checkDiskSpace,
  DiskSpaceError,
  getCloneBaseDir,
  SYMLINKS_CONFIG_KEY,
} from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";
import { PROJECT_ID_PATTERN } from "@/lib/repo/base-dir";
import { FS_WORKING_COPY_DEADLINE_MS } from "@/lib/watchdog-constants";

export type FsWorkingCopyInput = { projectId: string; sourcePath: string; branch: string };

type FsWorkingCopyErrorCode =
  | "branch_not_found"
  | "source_unreadable"
  | "source_outside_root"
  | "filesystem_disabled"
  | "copy_failed"
  | "disk_full";

// What an HTTP client sees. The detail (server paths, OS errors) stays in the
// server log. The run's errorMessage is no place for it: the project's owner
// reads that field, on the run page and in the failure email, not only the
// operator.
const PUBLIC_DETAIL: Record<FsWorkingCopyErrorCode, string> = {
  branch_not_found: "the project's branch does not exist in the source folder",
  source_unreadable: "the server cannot read the source folder",
  source_outside_root: "the source folder is outside the allowed filesystem root",
  filesystem_disabled: "filesystem projects are turned off on this instance",
  copy_failed: "the server could not copy the source folder",
  disk_full: "the server's disk does not have enough free space for the working copy",
};

export class FsWorkingCopyError extends Error {
  readonly code: FsWorkingCopyErrorCode;

  constructor(code: FsWorkingCopyErrorCode, detail: string, options?: { cause?: unknown }) {
    // Code-prefixed like `DiskSpaceError` (`disk_full: …`): the run's
    // errorMessage and the 400 body both show which failure it was.
    super(`${code}: ${detail}`, options);
    this.name = "FsWorkingCopyError";
    this.code = code;
  }

  /** The code-prefixed message for an HTTP response: no server paths. */
  get publicMessage(): string {
    return `${this.code}: ${PUBLIC_DETAIL[this.code]}`;
  }
}

const WORKING_COPIES_DIR_NAME = "fs";
// Skipped at any depth in a non-git copy: dependencies and nested git metadata.
const SKIPPED_ENTRY_NAMES = new Set(["node_modules", ".git"]);
// Standalone probes can lack a copy deadline. Do not preempt a regular copy.
const GIT_PROBE_TIMEOUT_MS = FS_WORKING_COPY_DEADLINE_MS + 60 * 1000;
// A temp dir older than this belongs to no live copy: the deadline stopped the
// copy that made it.
const STALE_TEMP_AGE_MS = FS_WORKING_COPY_DEADLINE_MS + 60 * 1000;

export function getFsWorkingCopyPath(projectId: string): string {
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(`getFsWorkingCopyPath: invalid projectId "${projectId}"`);
  }
  return join(getCloneBaseDir(), WORKING_COPIES_DIR_NAME, projectId);
}

/**
 * True when `target` is a filesystem project's working copy, a direct child of
 * `<CLONE_BASE_DIR>/fs/`. A GitHub clone sits at `<CLONE_BASE_DIR>/<projectId>`.
 */
export function isFsWorkingCopyPath(target: string): boolean {
  const rel = relative(join(getCloneBaseDir(), WORKING_COPIES_DIR_NAME), resolve(target));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel) && !rel.includes(sep);
}

/**
 * Bring the working copy to the current committed state of the source (git) or
 * to a fresh copy of the source (non-git).
 *
 * The copy has a wall-clock deadline, like the GitHub clone: the repo-clone
 * worker runs it in PREPARING_CLONE, and a copy still running when the
 * watchdog's window ends would race the re-queued run. A full disk fails with
 * `disk_full`, which the clone worker reports as such.
 *
 * The source passes the allowed-root check first (`checkSourceAllowed`), and
 * the copy reads the realpath that the check returns.
 */
export async function materializeFsWorkingCopy(
  input: FsWorkingCopyInput,
  options: { deadlineMs?: number; signal?: AbortSignal } = {}
): Promise<string> {
  options.signal?.throwIfAborted();
  const target = getFsWorkingCopyPath(input.projectId);
  const started = Date.now();
  const deadlineMs = options.deadlineMs ?? FS_WORKING_COPY_DEADLINE_MS;
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), deadlineMs);

  let mode: "git-clone" | "git-refresh" | "directory-copy";
  try {
    // The checked realpath, not the stored path: a link retargeted after the
    // check cannot change what is copied.
    const source = { ...input, sourcePath: await checkSourceAllowed(input.sourcePath) };
    // Every copy, a git refresh included, clears the temp dirs that a crashed
    // copy of this project left behind. Before the disk check: they hold space.
    signal.throwIfAborted();
    await removeStaleTemps(target);
    signal.throwIfAborted();
    // The free-space floor of the GitHub clone. The source size is unknown
    // without a full walk: a copy that fills the disk anyway fails on ENOSPC.
    await checkDiskSpace(0, getCloneBaseDir());
    const isGit = await inspectSource(source.sourcePath);
    signal.throwIfAborted();
    mode = isGit
      ? await syncFromGit(source, target, signal, !!options.signal)
      : await copyFromDirectory(source, target, signal);
  } catch (error) {
    // Preserve the first cause even if teardown also crosses the deadline.
    if (signal.aborted && signal.reason !== controller.signal.reason) throw signal.reason;
    const failure = controller.signal.aborted
      ? toDeadlineError(error, deadlineMs)
      : toWorkingCopyError(error);
    log.error("[FsWorkingCopy] Working copy failed", {
      projectId: input.projectId,
      code: failure.code,
      error: failure.message,
    });
    throw failure;
  } finally {
    clearTimeout(timer);
  }

  log.info("[FsWorkingCopy] Working copy ready", {
    projectId: input.projectId,
    mode,
    branch: mode === "directory-copy" ? null : input.branch,
    durationMs: Date.now() - started,
  });
  return target;
}

/**
 * Return the working copy path, creating the copy only when it is missing or is
 * on another branch than the project's (the branch changed since the last run).
 * The web routes use it: otherwise they never refresh, the next run does. A copy
 * that an older release made keeps its commit or its files, but it is rebuilt
 * without symlinks first. The allowed-root check runs before the existing copy
 * is returned: a source that left the root is not read from its old copy either.
 */
export async function ensureFsWorkingCopy(
  input: FsWorkingCopyInput,
  options: { signal?: AbortSignal } = {}
): Promise<string> {
  const { signal } = options;
  signal?.throwIfAborted();
  const { projectId, sourcePath, branch } = input;
  const target = getFsWorkingCopyPath(projectId);
  await checkSourceAllowed(sourcePath);
  try {
    // A missing path can be an interrupted upgrade. Recover that snapshot
    // before deciding whether to read the source again.
    signal?.throwIfAborted();
    await ensureSafeClone({ id: projectId, repoType: "filesystem", repoPath: sourcePath }, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw error instanceof CloneRebuildError ? toWorkingCopyError(error.cause) : error;
  }
  if (!(await pathExists(target)) || (await isOnOtherBranch(target, branch, signal))) {
    return materializeFsWorkingCopy(input, options);
  }
  signal?.throwIfAborted();
  return target;
}

/**
 * True when an existing working copy can hold symlinks, so nothing may read it
 * before it is built again. Git needs its own `core.symlinks=false` for
 * future checkouts. That setting says nothing about untracked files or
 * surviving links, so every copy also needs a clean tree.
 */
export async function canHoldSymlinks(
  target: string,
  signal: AbortSignal,
  { requireGit = false } = {}
): Promise<boolean> {
  try {
    signal.throwIfAborted();
    if (!(await lstat(target)).isDirectory() || (await holdsSymlink(target, signal))) return true;
    signal.throwIfAborted();
    if (!requireGit && !(await isGitWorkingCopy(target))) return false;
    // Read this copy's own config. A plain git config can pick up the app's
    // checkout around the copy, or a global setting.
    const probe = {
      cwd: target,
      signal: AbortSignal.any([signal, AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS)]),
    };
    const value = await readGitInGroup([
      "config",
      "--file",
      join(target, ".git", "config"),
      "--type=bool",
      "--get",
      SYMLINKS_CONFIG_KEY,
    ], probe);
    signal.throwIfAborted();
    if (value.trim() !== "false") return true;
    // A worktree override or an include can win over the local setting.
    const effective = await readGitInGroup(["config", "--type=bool", "--get", SYMLINKS_CONFIG_KEY], probe);
    signal.throwIfAborted();
    return effective.trim() !== "false";
  } catch (error) {
    signal.throwIfAborted();
    // The copy is disposable: one that cannot be checked is built again.
    log.warn("[FsWorkingCopy] Cannot check the copy for symlinks, building it again", {
      target,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * Searches a tree for a symlink and stops at the first one. It follows no link,
 * and it reads each folder as a stream: a large copy never has its full list of
 * files in memory.
 */
async function holdsSymlink(root: string, signal: AbortSignal): Promise<boolean> {
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    signal.throwIfAborted();
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted();
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) pending.push(join(dir, entry.name));
    }
  }
  return false;
}

/**
 * The project-creation guard, run again on every copy: `FS_PROJECT_ROOT` or the
 * filesystem switch may have changed since the project was created, and the
 * source path may now resolve elsewhere. Returns the source's realpath. Every
 * refusal is an `FsWorkingCopyError`, so the routes answer 400 with a public
 * reason. A blank `FS_PROJECT_ROOT`, or a configured bound that does not
 * resolve (`FS_PROJECT_ROOT` missing, say), refuses every path, like the switch
 * turned off: the instance setting is broken, not the project's folder. A
 * source that does not resolve (missing, not readable) stays
 * `source_unreadable`.
 */
export async function checkSourceAllowed(repoPath: string): Promise<string> {
  try {
    return await assertFilesystemRepoAllowed(repoPath);
  } catch (error) {
    if (
      error instanceof FilesystemDisabledError ||
      (error instanceof FilesystemRootError &&
        (error.code === "root_unset" || error.code === "root_unresolved"))
    ) {
      throw new FsWorkingCopyError("filesystem_disabled", error.message, { cause: error });
    }
    if (error instanceof FilesystemRootError) {
      throw new FsWorkingCopyError("source_outside_root", error.message, { cause: error });
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new FsWorkingCopyError(
      "source_unreadable",
      `cannot resolve the source directory ${repoPath}: ${message}`,
      { cause: error }
    );
  }
}

function toDeadlineError(error: unknown, deadlineMs: number): FsWorkingCopyError {
  if (error instanceof FsWorkingCopyError) return error;
  return new FsWorkingCopyError(
    "copy_failed",
    `the copy did not finish before its ${deadlineMs} ms deadline`,
    { cause: error }
  );
}

function toWorkingCopyError(error: unknown): FsWorkingCopyError {
  if (error instanceof FsWorkingCopyError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof DiskSpaceError) {
    return new FsWorkingCopyError("disk_full", message.replace(/^disk_full: /, ""), {
      cause: error,
    });
  }
  // ENOSPC from a file copy, or git's own "No space left on device".
  if (isErrnoCode(error, "ENOSPC") || /no space left on device/i.test(message)) {
    return new FsWorkingCopyError("disk_full", message, { cause: error });
  }
  return new FsWorkingCopyError("copy_failed", message, { cause: error });
}

/**
 * True when the working copy is a clone of a git source. Such a copy holds the
 * last commit of the project's branch: the source's uncommitted changes are not
 * in it.
 */
export async function isGitWorkingCopy(target: string): Promise<boolean> {
  return pathExists(join(target, ".git"));
}

/**
 * True when the source is a git repository: the next copy is then a clone of
 * its last commit on the project's branch. The same test as the copy's own
 * choice between a clone and a full copy. Callers that run before the copy is
 * (re)built ask the source, since the copy on disk can be missing or stale.
 */
export async function isGitSource(sourcePath: string): Promise<boolean> {
  return pathExists(join(sourcePath, ".git"));
}

/**
 * True when `target` is a git checkout whose branch is not `branch`: a working
 * copy, or the managed clone of a GitHub project.
 */
export async function isOnOtherBranch(
  target: string,
  branch: string,
  signal?: AbortSignal
): Promise<boolean> {
  const gitCopy = await isGitWorkingCopy(target);
  signal?.throwIfAborted();
  if (!gitCopy) return false;
  try {
    const deadline = AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS);
    // The full ref name: `--short` prints `heads/<branch>` when a tag has the
    // branch's name.
    const current = (await readGitInGroup(["symbolic-ref", "-q", "HEAD"], {
      cwd: target, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })).trim();
    signal?.throwIfAborted();
    return current !== `refs/heads/${branch}`;
  } catch (error) {
    signal?.throwIfAborted();
    // A detached or broken HEAD: the checkout is disposable, so refresh it.
    log.warn("[FsWorkingCopy] Cannot read the branch of the checkout, refreshing it", {
      target,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * `source_unreadable` unless the source is a readable directory. Returns whether
 * it is a git repo. The check reads the file system only. Git on the source: see
 * the rule on `sourceConfig`.
 */
async function inspectSource(sourcePath: string): Promise<boolean> {
  try {
    const info = await stat(sourcePath);
    if (!info.isDirectory()) {
      throw new Error(`${sourcePath} is not a directory`);
    }
    await access(sourcePath, constants.R_OK | constants.X_OK);
  } catch (error) {
    throw new FsWorkingCopyError(
      "source_unreadable",
      `cannot read the source directory ${sourcePath}`,
      { cause: error }
    );
  }

  if (!(await isGitSource(sourcePath))) return false;
  const gitEntry = join(sourcePath, ".git");
  try {
    await access(gitEntry, constants.R_OK);
  } catch (error) {
    throw new FsWorkingCopyError(
      "source_unreadable",
      `cannot read the git metadata in ${sourcePath}`,
      { cause: error }
    );
  }
  return true;
}

/**
 * `safe.directory` for the source: a mount owned by another uid is "dubious" to
 * git. Both the work tree and the git dir are listed, because the clone and
 * fetch transports check the git dir. Only ever read, never written.
 *
 * On the source, git runs only `for-each-ref` and a local clone and fetch. They
 * read refs and objects, not the work tree. A command that reads the work tree
 * (`status`, `add`, `diff`) starts the program that the repo's own
 * `core.fsmonitor` names. A new command of that kind on the source must get
 * `-c core.fsmonitor=false`.
 */
function sourceConfig(sourcePath: string): string[] {
  return [
    `safe.directory=${sourcePath}`,
    `safe.directory=${join(sourcePath, ".git")}`,
    `${SYMLINKS_CONFIG_KEY}=false`,
  ];
}

async function syncFromGit(
  { sourcePath, branch }: FsWorkingCopyInput,
  target: string,
  signal: AbortSignal,
  cancellable: boolean
): Promise<"git-clone" | "git-refresh"> {
  await assertBranchExists(sourcePath, branch, signal);
  signal.throwIfAborted();

  // A refresh keeps the symlinks of a copy made without `core.symlinks=false`:
  // such a copy is cloned again.
  if (!cancellable && (await isGitWorkingCopy(target)) && !(await canHoldSymlinks(target, signal))) {
    try {
      await refreshGitCopy(sourcePath, branch, target, signal);
      return "git-refresh";
    } catch (error) {
      // Past the deadline there is no time left for a re-clone.
      if (signal.aborted) throw error;
      // The copy is disposable: a broken one (stale index.lock, interrupted
      // reset) is rebuilt from the source instead of failing every later run.
      log.warn("[FsWorkingCopy] Refresh failed, re-cloning the working copy", {
        target,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await replaceDirectory(target, signal, async (tmp) => {
    // `--config` writes the setting into the copy's own config before the
    // checkout, so the clone and every later refresh write links as text.
    await runGitInGroup([
      ...sourceConfig(sourcePath).flatMap(value => ["-c", value]),
      "clone",
      "--no-hardlinks",
      "--single-branch",
      "--config",
      `${SYMLINKS_CONFIG_KEY}=false`,
      "--branch",
      branch,
      "--",
      sourcePath,
      tmp,
    ], { cwd: dirname(tmp), signal });
    if (await canHoldSymlinks(tmp, signal, { requireGit: true })) {
      throw new Error("The new working copy can hold symlinks");
    }
  });
  return "git-clone";
}

async function assertBranchExists(
  sourcePath: string,
  branch: string,
  signal: AbortSignal
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const output = await readGitInGroup([
    ...sourceConfig(sourcePath).flatMap(value => ["-c", value]),
    "for-each-ref",
    "--format=%(refname)",
    "--",
    ref,
  ], { cwd: sourcePath, signal });
  // for-each-ref also matches refs below `ref/`: require the exact name.
  if (!output.split("\n").some((line) => line.trim() === ref)) {
    throw new FsWorkingCopyError(
      "branch_not_found",
      `branch "${branch}" does not exist in ${sourcePath}`
    );
  }
}

async function refreshGitCopy(
  sourcePath: string,
  branch: string,
  target: string,
  signal: AbortSignal
): Promise<void> {
  const config = sourceConfig(sourcePath).flatMap(value => ["-c", value]);
  const write = (args: string[]) => runGitInGroup([...config, ...args], { cwd: target, signal });
  // The project's path or branch may have changed since the first clone.
  await write(["remote", "set-url", "origin", sourcePath]);
  await write(["fetch", "origin", "--", `refs/heads/${branch}`]);
  await write(["reset", "--hard", "FETCH_HEAD"]);
  // Name the checked-out branch after the project's branch, so the context
  // builder's `checkout <branch>` finds it after a branch change.
  await write(["checkout", "-B", branch]);
  await write(["clean", "-ffdx"]);
}

// Unreadable source entries named in the warning, at most this many.
const SKIPPED_EXAMPLES_MAX = 5;

async function copyFromDirectory(
  { projectId, sourcePath }: FsWorkingCopyInput,
  target: string,
  signal: AbortSignal
): Promise<"directory-copy"> {
  await replaceDirectory(target, signal, (tmp) =>
    copyDirectory({ projectId, from: sourcePath, to: tmp, sourceMayChange: true, signal })
  );
  return "directory-copy";
}

/**
 * Copies a tree into the empty folder `to`, which is inside the clone base dir.
 * `from` is a non-git source, or the non-git copy that an older release made of
 * one. `sourceMayChange` is false for such a copy: nobody edits it, so a file
 * that disappears or cannot be read would leave an incomplete snapshot.
 */
export async function copyDirectory({
  projectId,
  from,
  to,
  sourceMayChange,
  signal,
}: {
  projectId: string;
  from: string;
  to: string;
  sourceMayChange: boolean;
  signal: AbortSignal;
}): Promise<void> {
  // A source that contains the clone base dir would copy its own temp dir
  // into itself until the path is too long. Both sides are canonical, so a
  // symlinked ancestor on either side cannot hide that they are one
  // directory. The walk descends only real directories, so every path
  // under the canonical root is canonical too. The clone base dir exists
  // here: the caller made the temp dir inside it.
  const walk: CopyWalk = {
    sourceRoot: await realpath(from),
    cloneBaseDir: await realpath(getCloneBaseDir()),
    sourceMayChange,
    skipped: [],
    signal,
  };
  await copyTree(walk.sourceRoot, to, walk);
  if (walk.skipped.length > 0) {
    // One unreadable file (a private key, a locked folder) must not block the
    // whole audit: the copy holds everything the server can read.
    log.warn("[FsWorkingCopy] Skipped unreadable entries in the source", {
      projectId,
      skipped: walk.skipped.length,
      examples: walk.skipped.slice(0, SKIPPED_EXAMPLES_MAX),
    });
  }
}

type CopyWalk = {
  sourceRoot: string;
  cloneBaseDir: string;
  sourceMayChange: boolean;
  skipped: string[];
  signal: AbortSignal;
};

/**
 * Recursive copy of a non-git source. Directories are created with default
 * modes, so the copy stays writable even when the source tree is read-only.
 * A symlink becomes a text file with the link's target, as in a git copy.
 * Sockets, FIFOs and devices are not source code and are skipped, and so is the
 * clone base dir when the source contains it. A file or directory the server may
 * not read is left out and its path relative to the source goes into
 * `walk.skipped`. An entry deleted from the source while the walk runs is left
 * out too: the copy holds what the source still has. When the source must not
 * change (`walk.sourceMayChange`), such an entry fails the copy. The walk stops
 * when `walk.signal` aborts.
 */
async function copyTree(sourceDir: string, targetDir: string, walk: CopyWalk): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    if (sourceDir !== walk.sourceRoot && canLeaveOut(error, walk)) return;
    throw error;
  }
  for (const entry of entries) {
    walk.signal.throwIfAborted();
    if (SKIPPED_ENTRY_NAMES.has(entry.name)) continue;

    const from = join(sourceDir, entry.name);
    const to = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      if (from === walk.cloneBaseDir) continue;
      const dirAccess = await directoryAccess(from, walk);
      if (dirAccess === "vanished") continue;
      if (dirAccess === "unreadable") {
        walk.skipped.push(relative(walk.sourceRoot, from));
        continue;
      }
      await mkdir(to);
      await copyTree(from, to, walk);
    } else if (entry.isFile()) {
      try {
        await copyFile(from, to);
      } catch (error) {
        if (canLeaveOut(error, walk)) continue;
        if (!walk.sourceMayChange || !isErrnoCode(error, "EACCES", "EPERM")) throw error;
        walk.skipped.push(relative(walk.sourceRoot, from));
      }
    } else if (entry.isSymbolicLink()) {
      let link: string;
      try {
        link = await readlink(from);
      } catch (error) {
        if (canLeaveOut(error, walk)) continue;
        throw error;
      }
      await writeFile(to, link);
    }
  }
}

async function directoryAccess(
  path: string,
  walk: CopyWalk
): Promise<"readable" | "unreadable" | "vanished"> {
  try {
    await access(path, constants.R_OK | constants.X_OK);
    return "readable";
  } catch (error) {
    if (walk.sourceMayChange && isErrnoCode(error, "EACCES", "EPERM")) return "unreadable";
    if (canLeaveOut(error, walk)) return "vanished";
    throw error;
  }
}

function canLeaveOut(error: unknown, walk: CopyWalk): boolean {
  return walk.sourceMayChange && isVanished(error);
}

/** The source entry was deleted (or a parent replaced by a file) after the listing. */
function isVanished(error: unknown): boolean {
  return isErrnoCode(error, "ENOENT", "ENOTDIR");
}

/**
 * Build a new tree in a temp dir next to `target`, then swap it in. Nothing of
 * the old copy is carried over. The first copy is a single atomic
 * rename. The temp dir is removed when anything fails; the ones a crashed
 * process left behind are removed by the next copy of the same project
 * (`removeStaleTemps`). A build that ends after the deadline is not swapped
 * in: an awaited step (the last file copy, the clone) can outlast it.
 */
async function replaceDirectory(
  target: string,
  signal: AbortSignal,
  build: (tmp: string) => Promise<void>
): Promise<void> {
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const tmp = await mkdtemp(join(parent, tempPrefix(target)));
  try {
    signal.throwIfAborted();
    await build(tmp);
    signal.throwIfAborted();
    await swapInto(tmp, target, signal);
  } finally {
    // A no-op after a successful swap: `tmp` was renamed to `target`.
    await rm(tmp, { recursive: true, force: true });
  }
}

function tempPrefix(target: string): string {
  return `.${basename(target)}.tmp-`;
}

/**
 * Remove the temp copies of `target` and their `.old` swaps that a crashed
 * process left beside it. Only those older than the copy deadline: a younger
 * one may belong to a copy that is still running.
 */
async function removeStaleTemps(target: string): Promise<void> {
  const parent = dirname(target);
  const prefix = tempPrefix(target);
  const cutoff = Date.now() - STALE_TEMP_AGE_MS;
  let names: string[];
  try {
    names = await readdir(parent);
  } catch (error) {
    // No `<base>/fs/` yet: no copy ever ran, so nothing is left behind.
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(parent, name);
    try {
      if ((await stat(path)).mtimeMs >= cutoff) continue;
    } catch (error) {
      if (isVanished(error)) continue;
      throw error;
    }
    await rm(path, { recursive: true, force: true });
  }
}

async function swapInto(tmp: string, target: string, signal: AbortSignal): Promise<void> {
  if (!(await pathExists(target))) {
    try {
      signal.throwIfAborted();
      await rename(tmp, target);
    } catch (error) {
      // A concurrent caller created the copy between the check and the
      // rename. Its copy is as fresh as ours: keep it.
      if (isErrnoCode(error, "ENOTEMPTY", "EEXIST") && (await pathExists(target))) return;
      throw error;
    }
    return;
  }

  const old = `${tmp}.old`;
  signal.throwIfAborted();
  await rename(target, old);
  try {
    signal.throwIfAborted();
    await rename(tmp, target);
  } catch (error) {
    // Put the previous copy back so the project still has one.
    await rename(old, target);
    throw error;
  }
  await rm(old, { recursive: true, force: true });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT", "ENOTDIR")) return false;
    throw error;
  }
}

function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    codes.includes((error as { code: string }).code)
  );
}
