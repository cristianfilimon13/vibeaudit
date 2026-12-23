/**
 * The trial copy.
 *
 * Mutants are never applied to the real tree: on a filesystem project that is
 * the user's working directory. The walker's files are copied to
 * `<CLONE_BASE_DIR>/checklist-trials/<versionId>/`; the validator runs the
 * trial scan and the mutants there. The caller disposes the copy in `finally`,
 * so it goes on failure too; `purgeStaleTrialCopies` (retention) removes
 * what a crashed job left behind.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { normalizePath } from "@/lib/audit/lineage/key";
import { resolveContainedPath } from "@/lib/audit/tools/contained-path";
import { getCloneBaseDir } from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";

export type TrialCopy = { dir: string; dispose(): Promise<void> };

export const TRIAL_COPIES_DIR_NAME = "checklist-trials";

/** A version id is one path segment: no separators, no dots-only names. */
const VERSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function getTrialCopiesRoot(): string {
  return path.join(getCloneBaseDir(), TRIAL_COPIES_DIR_NAME);
}

export async function createTrialCopy(
  repoPath: string,
  files: string[],
  versionId: string
): Promise<TrialCopy> {
  if (!VERSION_ID_PATTERN.test(versionId)) {
    throw new Error(`createTrialCopy: invalid versionId "${versionId}"`);
  }
  const root = getTrialCopiesRoot();
  const dir = path.join(root, versionId);
  const repoRoot = await fs.realpath(repoPath);

  // A dir with this id can only be a leftover of a crashed attempt on the same
  // version: start from a clean copy, never from someone's half-applied mutant.
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });

  const copy = makeTrialCopy(dir);
  try {
    for (const file of [...new Set(files.map(normalizePath))]) {
      const relative = assertSafeRelativePath(file);
      const source = await fs.realpath(path.join(repoRoot, relative));
      assertInside(repoRoot, source, `trial source ${file}`);
      const target = resolveInside(dir, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(source, target);
    }
  } catch (error) {
    await copy.dispose();
    throw error;
  }
  log.info("[Checklist] trial copy created", { dir, files: files.length });
  return copy;
}

function makeTrialCopy(dir: string): TrialCopy {
  return {
    dir,
    async dispose() {
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch (error) {
        // Logged, not thrown: dispose runs in the caller's `finally`, where a
        // throw would mask the real outcome. The retention sweep removes the dir.
        log.error("[Checklist] trial copy dispose failed", {
          dir,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/**
 * Removes trial copies whose directory is older than `olderThanMs` and returns
 * how many it removed. A missing root means nothing to purge.
 */
export async function purgeStaleTrialCopies(olderThanMs: number): Promise<number> {
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new Error(`purgeStaleTrialCopies: olderThanMs must be >= 0, got ${olderThanMs}`);
  }
  const root = getTrialCopiesRoot();
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return 0;
    throw error;
  }

  const cutoff = Date.now() - olderThanMs;
  let removed = 0;
  for (const entry of entries) {
    const dir = path.join(root, entry);
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.mtimeMs > cutoff) continue;
    await fs.rm(dir, { recursive: true, force: true });
    removed += 1;
  }
  if (removed > 0) log.info("[Checklist] stale trial copies purged", { root, removed });
  return removed;
}

// ---------------------------------------------------------------------------
// Path safety — shared with the validator (mutants, citations)
// ---------------------------------------------------------------------------

/**
 * A repo-relative path, normalized. Rejects absolute paths, `..` segments and
 * empty paths: a relative path from an LLM or a user never leaves its root.
 */
export function assertSafeRelativePath(filePath: string): string {
  const normalized = normalizePath(filePath);
  if (
    normalized === "" ||
    path.isAbsolute(filePath.trim()) ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((segment) => segment === ".." || segment === "")
  ) {
    throw new UnsafePathError(filePath);
  }
  return normalized;
}

/** `root/relative`, checked to stay inside `root` (separator-aware). */
export function resolveInside(root: string, relative: string): string {
  const resolved = path.resolve(root, assertSafeRelativePath(relative));
  assertInside(root, resolved, relative);
  return resolved;
}

/**
 * `resolveInside`, then the realpath check: a committed symlink that leads out
 * of `root` is refused like a `..` path. Every checklist read or write of a
 * repo or trial file goes through here. A path that does not exist comes back
 * lexical, so the caller's read fails with ENOENT as before.
 */
export async function resolveInsideReal(root: string, relative: string): Promise<string> {
  const normalized = assertSafeRelativePath(relative);
  const lexical = resolveInside(root, normalized);
  const contained = await resolveContainedPath(root, normalized);
  if (contained.ok) return contained.realPath;
  if (contained.reason === "missing") return lexical;
  throw new UnsafePathError(relative);
}

function assertInside(root: string, candidate: string, label: string): void {
  const base = path.resolve(root);
  if (candidate !== base && !candidate.startsWith(base + path.sep)) {
    throw new UnsafePathError(label);
  }
}

export class UnsafePathError extends Error {
  constructor(readonly filePath: string) {
    super(`Path escapes its root: ${filePath}`);
    this.name = "UnsafePathError";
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
