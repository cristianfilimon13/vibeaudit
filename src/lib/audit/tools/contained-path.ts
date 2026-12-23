import { realpath } from "fs/promises";
import path from "path";

import { log } from "@/lib/logger";

import { RepoPathError, assertPathInRepo, isInsideRepoRoot } from "./path-guard";

/**
 * The outcome of `resolveContainedPath`. `realPath` is the target after every
 * symlink, and it is always inside the repository root.
 */
export type ContainedPathResult =
  | { ok: true; realPath: string }
  | { ok: false; reason: "missing" | "outside" | "unsupported" };

/**
 * Resolves a path that a model gave (a finding path, a checklist path) inside
 * `repoPath`. Every repo read of such a path goes through here, so a `../`
 * path or a committed symlink never leads a read out of the repository.
 *
 * The repository path is resolved against the working directory once, then
 * the candidate is joined to it: a leading `/` stays relative to the
 * repository. A target that does not exist is `outside` when its nearest
 * existing ancestor already resolves outside the repository (a new path under
 * a directory symlink that points out), else `missing`. Any
 * other filesystem error is logged and reads as `missing`. It never throws.
 */
export async function resolveContainedPath(
  repoPath: string,
  candidate: string
): Promise<ContainedPathResult> {
  // The separator rule applies to the candidate, never to the repository path:
  // a working copy under a folder whose name has a backslash stays readable.
  if (candidate.includes("\\")) {
    return { ok: false, reason: "unsupported" };
  }
  const root = path.resolve(repoPath);
  const target = path.join(root, candidate);
  try {
    const realPath = await assertPathInRepo(root, path.relative(root, target) || ".");
    return { ok: true, realPath };
  } catch (error) {
    if (!(error instanceof RepoPathError)) {
      return unresolved(root, candidate, error);
    }
    switch (error.code) {
      case "unsupported_path":
        return { ok: false, reason: "unsupported" };
      case "outside_repo":
        return { ok: false, reason: "outside" };
      case "missing":
        return classifyMissing(root, candidate, target);
    }
  }
}

async function classifyMissing(
  repoPath: string,
  candidate: string,
  target: string
): Promise<ContainedPathResult> {
  try {
    const resolvedRoot = await realpath(repoPath);
    const resolvedAncestor = await realpathOfNearestAncestor(path.dirname(target));
    return isInsideRepoRoot(resolvedRoot, resolvedAncestor)
      ? { ok: false, reason: "missing" }
      : { ok: false, reason: "outside" };
  } catch (error) {
    return unresolved(repoPath, candidate, error);
  }
}

// Walks up from `start` to the first directory that exists and returns its
// realpath. Only ENOENT moves the walk up; any other error is thrown.
async function realpathOfNearestAncestor(start: string): Promise<string> {
  let current = start;
  for (;;) {
    try {
      return await realpath(current);
    } catch (error) {
      const parent = path.dirname(current);
      if ((error as { code?: string }).code !== "ENOENT" || parent === current) {
        throw error;
      }
      current = parent;
    }
  }
}

function unresolved(
  repoPath: string,
  candidate: string,
  error: unknown
): ContainedPathResult {
  log.warn("contained_path_resolve_failed", {
    repoPath,
    candidate,
    code: (error as { code?: string }).code,
    error: error instanceof Error ? error.message : String(error),
  });
  return { ok: false, reason: "missing" };
}
