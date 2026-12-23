import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { readGitInGroup } from "@/lib/github/git-process";
import { log } from "@/lib/logger";

/**
 * The HEAD commit of the repository whose root is `dir`, or null when `dir` is
 * not a repository root, does not exist, or has no commit yet.
 *
 * The root check matters for a non-git filesystem working copy: it
 * sits under `<CLONE_BASE_DIR>/fs/<id>`, and with the default `./repos` that
 * folder is inside the app's own checkout, where a plain `git rev-parse HEAD`
 * returns the app's HEAD instead of "no HEAD".
 */
export async function readRepoRootHeadSha(dir: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  try {
    // A repository root has a .git directory or a worktree's .git file.
    // Checking locally also avoids invoking Git in a plain folder.
    const metadata = await lstat(join(dir, ".git")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    signal?.throwIfAborted();
    if (!metadata) return null;
    const deadline = AbortSignal.timeout(60_000);
    const head = await readGitInGroup(["rev-parse", "--show-prefix", "--verify", "HEAD"], {
      cwd: dir,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    signal?.throwIfAborted();
    // Only the worktree root has an empty prefix.
    return head.startsWith("\n") ? head.trim() : null;
  } catch (error) {
    signal?.throwIfAborted();
    // Every caller handles null as a value. Keep a diagnostic for a repo
    // without a commit or a failed probe, without logging raw Git output.
    log.warn("[GitHead] Cannot read HEAD", {
      dir,
      error: `git rev-parse HEAD: ${error instanceof Error ? error.message : String(error)}`,
    });
    return null;
  }
}
