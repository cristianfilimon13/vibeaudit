import { promises as fs } from "node:fs";
import path from "node:path";

import ignore, { type Ignore } from "ignore";

const IGNORED_TOP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "out",
  ".turbo",
  ".cache",
  "coverage",
  ".nyc_output",
  "playwright-report",
  "test-results",
  "docs",
  "documentation",
  "public",
  "static",
  "assets",
  "media",
  "images",
  "videos",
]);

export async function getRepoSizeBytes(repoPath: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const matcher = await loadGitignoreMatcher(repoPath, signal);
  return walkSize(repoPath, repoPath, matcher, signal);
}

async function loadGitignoreMatcher(repoPath: string, signal?: AbortSignal): Promise<Ignore | null> {
  const gitignorePath = path.join(repoPath, ".gitignore");
  try {
    const content = await fs.readFile(gitignorePath, { encoding: "utf-8", signal });
    return ignore().add(content);
  } catch {
    return null;
  }
}

async function walkSize(
  dir: string,
  repoRoot: string,
  matcher: Ignore | null,
  signal?: AbortSignal
): Promise<number> {
  signal?.throwIfAborted();
  let total = 0;
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (IGNORED_TOP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(repoRoot, full);
      if (matcher && rel && matcher.ignores(entry.isDirectory() ? `${rel}/` : rel)) {
        continue;
      }
      try {
        if (entry.isDirectory()) {
          total += await walkSize(full, repoRoot, matcher, signal);
        } else if (entry.isFile()) {
          const stat = await fs.stat(full);
          total += stat.size;
        }
      } catch {
        signal?.throwIfAborted();
        continue;
      }
    }
  } catch {
    signal?.throwIfAborted();
    return total;
  }
  signal?.throwIfAborted();
  return total;
}
