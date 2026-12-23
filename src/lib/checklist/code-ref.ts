/**
 * Which code a checklist version or run saw.
 *
 *   - `git_sha`: HEAD of the repo when `repoPath` is a git repo root with a commit.
 *   - `content_hash`: sha256 over the sorted `(path, size, mtime)` of `files` —
 *     a cheap fingerprint of a local snapshot, not proof of identical content.
 *     A file that does not resolve inside the repo (gone, or a symlink that
 *     leads out) is never stat'ed: it enters as `(path, null, null)`. So does
 *     a file that is gone between its resolve and its stat.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";

import { CheckRepoActions, simpleGit } from "simple-git";

import { normalizePath } from "@/lib/audit/lineage/key";
import { resolveContainedPath } from "@/lib/audit/tools/contained-path";
import { log } from "@/lib/logger";

import type { CodeRefKind } from "./types";

export async function computeCodeRef(
  repoPath: string,
  files: string[]
): Promise<{ codeRef: string; codeRefKind: CodeRefKind }> {
  const sha = await readHeadSha(repoPath);
  if (sha) return { codeRef: sha, codeRefKind: "git_sha" };
  return { codeRef: await contentHash(repoPath, files), codeRefKind: "content_hash" };
}

async function readHeadSha(repoPath: string): Promise<string | null> {
  const git = simpleGit(repoPath);
  // Root only: a folder inside someone else's repo would get that repo's HEAD,
  // which says nothing about the folder.
  if (!(await git.checkIsRepo(CheckRepoActions.IS_REPO_ROOT))) return null;
  try {
    const sha = (await git.revparse(["--verify", "HEAD"])).trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  } catch (error) {
    // A repo without a commit has no HEAD: the snapshot hash takes over.
    log.warn("[Checklist] git repo without a resolvable HEAD, using content_hash", {
      repoPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function statIfPresent(realPath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    return await fs.stat(realPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

async function contentHash(repoPath: string, files: string[]): Promise<string> {
  const entries = await Promise.all(
    [...new Set(files.map(normalizePath))].map(async (file) => {
      const contained = await resolveContainedPath(repoPath, file);
      if (!contained.ok) return { file, size: null, mtimeMs: null };
      const stat = await statIfPresent(contained.realPath);
      if (stat === null) {
        log.warn("[Checklist] file gone between its resolve and its stat; hashed as missing", { file });
        return { file, size: null, mtimeMs: null };
      }
      return { file, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    })
  );
  entries.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(`${entry.file}\0${entry.size ?? "null"}\0${entry.mtimeMs ?? "null"}\n`);
  }
  return hash.digest("hex");
}
