import { readdir, realpath, stat } from "fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { isPathInsideParent } from "@/lib/audit/tools/path-guard";
import { getCloneBaseDir } from "@/lib/github/repo-manager";
import { validateEnv } from "@/lib/env";

/**
 * The folder browser of the new-project Filesystem step. It lists the
 * subfolders of one folder inside FS_PROJECT_ROOT, so the user can pick a repo
 * instead of typing its path.
 *
 * It applies the same bounds as `assertFilesystemRepoAllowed`
 * (src/lib/audit/tools/path-guard.ts), with the same `isPathInsideParent`
 * rule: both sides go through realpath(), so a `..` segment or a symlink
 * cannot reach a folder outside the root, and the clone base directory stays
 * hidden. Every folder it offers is one that project creation accepts. It
 * lists folder names only, never file contents. A path outside the root is
 * refused the same way whether it exists or not (`resolveRequestedPath`).
 */

/** A folder with more subfolders than this shows the first ones only. */
export const FS_BROWSE_MAX_ENTRIES = 500;

/** Subfolders resolved at a time while a listing fills the cap. */
const FS_BROWSE_BATCH_SIZE = 32;

/** Not repos, and large enough to make a listing slow. Dot folders are hidden too. */
const HIDDEN_FOLDER_NAMES = new Set(["node_modules"]);

export type FsBrowseErrorCode =
  | "filesystem_disabled"
  | "no_root"
  | "root_missing"
  | "outside_root"
  | "not_found"
  | "not_a_directory"
  | "not_readable";

export class FsBrowseError extends Error {
  constructor(readonly code: FsBrowseErrorCode) {
    super(code);
    this.name = "FsBrowseError";
  }
}

export interface FsBrowseEntry {
  name: string;
  /** Absolute path under the configured root, ready for POST /api/projects. */
  path: string;
  /** The folder has a `.git` entry (a folder, or a file for worktrees and submodules). */
  isGitRepo: boolean;
}

export interface FsBrowseListing {
  /** FS_PROJECT_ROOT as configured, normalized. */
  root: string;
  /** The listed folder. Equal to `root` at the top. */
  path: string;
  /** The folder one level up, or null at the root. */
  parent: string | null;
  entries: FsBrowseEntry[];
  /** True when the folder has more than FS_BROWSE_MAX_ENTRIES subfolders. */
  truncated: boolean;
}

export async function browseFilesystem(requestedPath?: string): Promise<FsBrowseListing> {
  const env = validateEnv();
  if (!env.ALLOW_FILESYSTEM_PROJECTS) throw new FsBrowseError("filesystem_disabled");

  const configuredRoot = env.FS_PROJECT_ROOT?.trim();
  if (!configuredRoot) throw new FsBrowseError("no_root");

  // Paths go back to the UI under the root as configured, not as realpath()
  // resolves it: a root behind a symlink (macOS /tmp, a bind mount) keeps the
  // spelling the Filesystem card shows. The exception is in displayRootFor.
  const realRoot = await realpathOr(configuredRoot, "root_missing");
  const displayRoot = await displayRootFor(configuredRoot, realRoot);
  const realCloneBase = await cloneBaseRealpath();

  const isAllowed = (realPath: string) =>
    isPathInsideParent(realRoot, realPath, { allowEqual: true }) &&
    !isInsideCloneBase(realCloneBase, realPath);
  const realTarget = requestedPath
    ? await resolveRequestedPath(requestedPath, [displayRoot, realRoot], realCloneBase, isAllowed)
    : realRoot;
  if (!isAllowed(realTarget)) throw new FsBrowseError("outside_root");
  const targetRel = relative(realRoot, realTarget);

  const targetStat = await stat(realTarget);
  if (!targetStat.isDirectory()) throw new FsBrowseError("not_a_directory");

  const displayTarget = targetRel === "" ? displayRoot : join(displayRoot, targetRel);
  const parent = targetRel === "" ? null : join(displayRoot, dirname(targetRel));

  const dirents = await readFolder(realTarget);
  const candidates = dirents
    .filter((entry) => !entry.name.startsWith(".") && !HIDDEN_FOLDER_NAMES.has(entry.name))
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const { items: shown, truncated } = await takeFirstAllowed(
    candidates,
    async (name) => {
      const realChild = await allowedChildFolder(join(realTarget, name), realRoot, realCloneBase);
      return realChild ? { name, realChild } : null;
    },
    FS_BROWSE_MAX_ENTRIES,
  );

  const entries = await Promise.all(
    shown.map(async ({ name, realChild }) => ({
      name,
      path: join(displayTarget, name),
      isGitRepo: await exists(join(realChild, ".git")),
    })),
  );

  return {
    root: displayRoot,
    path: displayTarget,
    parent,
    entries,
    truncated,
  };
}

/**
 * The real path of the requested path. The caller still checks that it is
 * allowed. A path outside the root gets `outside_root` whether it exists or
 * not, so the answer does not show what is on the disk there:
 *
 * - The path is checked as text before any disk call on it, under either
 *   spelling of the root. The disk calls then use the normalized text: the raw
 *   text `<root>/../x/../<root>` resolves only when `x` exists next to the root.
 * - A realpath() error is reported only when the nearest ancestor that
 *   resolves is allowed. Below a link to a folder outside, every error (missing,
 *   a file in the middle, no permission) gives `outside_root`, as an existing
 *   path does.
 *
 * A broken link inside the root gives `not_found`, wherever it points: the
 * nearest ancestor that resolves is the folder that holds the link.
 */
async function resolveRequestedPath(
  requestedPath: string,
  rootSpellings: readonly string[],
  realCloneBase: string | null,
  isAllowed: (realPath: string) => boolean,
): Promise<string> {
  const normalized = resolve(requestedPath);
  const matchingRoots = rootSpellings.filter((root) =>
    isPathInsideParent(root, normalized, { allowEqual: true })
  );
  // A missing clone base still reserves its name. A link beneath it could
  // otherwise make a request look safe after realpath follows it back out.
  if (
    matchingRoots.length === 0 ||
    matchingRoots.some((root) =>
      rootSpellings.some((spelling) =>
        isInsideCloneBase(getCloneBaseDir(), join(spelling, relative(root, normalized)))
      )
    ) ||
    isInsideCloneBase(realCloneBase, normalized)
  ) {
    throw new FsBrowseError("outside_root");
  }
  try {
    return await realpathOr(normalized, "not_found");
  } catch (error) {
    if (!isAllowed(await resolveMissingPath(normalized))) {
      throw new FsBrowseError("outside_root");
    }
    throw error;
  }
}

/**
 * Resolve the nearest existing ancestor and put back the unresolved suffix.
 * Both the request and an as yet missing clone base may use different aliases
 * of that ancestor. The caller still reports the original filesystem error.
 */
async function resolveMissingPath(path: string): Promise<string> {
  let parent = dirname(path);
  for (;;) {
    try {
      return join(await realpath(parent), relative(parent, path));
    } catch (error) {
      if (parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
}

/**
 * The first `limit` names that `check` allows, in input order, and whether
 * more were allowed. It checks `batchSize` names at a time and stops once it
 * has `limit + 1`, so a folder with thousands of subfolders costs about
 * `limit` checks, not one for each subfolder.
 */
export async function takeFirstAllowed<T>(
  names: readonly string[],
  check: (name: string) => Promise<T | null>,
  limit: number,
  batchSize = FS_BROWSE_BATCH_SIZE,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  for (let start = 0; start < names.length && items.length <= limit; start += batchSize) {
    const batch = await Promise.all(names.slice(start, start + batchSize).map(check));
    for (const item of batch) {
      if (item !== null) items.push(item);
    }
  }
  return { items: items.slice(0, limit), truncated: items.length > limit };
}

/**
 * The real path of a child folder, or null when the user may not open it: it
 * is not a folder, a symlink points outside the root or into the clone base,
 * or the link is broken.
 */
async function allowedChildFolder(
  childPath: string,
  realRoot: string,
  realCloneBase: string | null,
): Promise<string | null> {
  let realChild: string;
  try {
    realChild = await realpath(childPath);
    if (!(await stat(realChild)).isDirectory()) return null;
  } catch (error) {
    if (isMissingOrDenied(error)) return null;
    throw error;
  }
  // allowEqual: false hides a link back to the root: the root is never a project.
  if (!isPathInsideParent(realRoot, realChild, { allowEqual: false })) return null;
  if (isInsideCloneBase(realCloneBase, realChild)) return null;
  return realChild;
}

/**
 * The configured root, normalized, when it names the same folder as its
 * realpath; else the realpath. resolve() drops `link/..` as text while
 * realpath() follows the link first, so a root like `/tmp/..` has two
 * spellings for two different folders, and only the realpath is right.
 */
async function displayRootFor(configuredRoot: string, realRoot: string): Promise<string> {
  const normalized = resolve(configuredRoot);
  if (normalized === realRoot) return realRoot;
  try {
    return (await realpath(normalized)) === realRoot ? normalized : realRoot;
  } catch (error) {
    if (isMissingOrDenied(error)) return realRoot;
    throw error;
  }
}

async function readFolder(realTarget: string) {
  try {
    return await readdir(realTarget, { withFileTypes: true });
  } catch (error) {
    if ((error as { code?: string }).code === "EACCES") {
      throw new FsBrowseError("not_readable");
    }
    throw error;
  }
}

async function realpathOr(path: string, code: FsBrowseErrorCode): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const errno = (error as { code?: string }).code;
    if (errno === "ENOENT" || errno === "ENOTDIR") throw new FsBrowseError(code);
    if (errno === "EACCES") throw new FsBrowseError("not_readable");
    throw error;
  }
}

/**
 * The clone base the workers write to: CLONE_BASE_DIR, else ./repos
 * (`getCloneBaseDir`). Its name is reserved even before the first clone.
 */
async function cloneBaseRealpath(): Promise<string> {
  const base = resolve(getCloneBaseDir());
  try {
    return await realpath(base);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return resolveMissingPath(base);
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingOrDenied(error)) return false;
    throw error;
  }
}

function isMissingOrDenied(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "ELOOP";
}

/**
 * True when `realPath` is the clone base or any real descendant of it. Only a
 * `..` segment leaves the clone base, so a folder named `..x` inside it is
 * still inside. `isPathInsideParent` is not used here: it counts `..x` as
 * outside, which is right for the root bound (it refuses more) and wrong for
 * an exclusion (it would let `..x` through).
 */
function isInsideCloneBase(realCloneBase: string | null, realPath: string): boolean {
  if (realCloneBase === null) return false;
  const rel = relative(realCloneBase, realPath);
  return !(isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`));
}
