/**
 * The clone base dir, and the project-id rule for the paths built under it
 * from a project id: the GitHub clone `<base>/<projectId>`, the filesystem
 * working copy `<base>/fs/<projectId>` and the graph store
 * `<base>/graphs/<projectId>`.
 *
 * A module of its own, so the graph store locator imports neither the working
 * copy nor the GitHub client chain of `@/lib/github/repo-manager`.
 */
import { join, resolve } from "node:path";

import { validateEnv } from "@/lib/env";

export function getCloneBaseDir(): string {
  const configured = validateEnv().CLONE_BASE_DIR;
  return resolve(configured && configured.length > 0 ? configured : "./repos");
}

// A project id is one path segment. Every locator checks it, so its path, and
// the recursive deletes on it, never resolve outside its own directory.
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// Shared roots for filesystem copies, graph stores and checklist trial copies.
const RESERVED_CLONE_DIR_NAMES = new Set(["fs", "graphs", "checklist-trials"]);

/**
 * A GitHub project's managed clone: `<CLONE_BASE_DIR>/<projectId>`. Reserved
 * names are refused in any letter case: on a case-insensitive disk `FS` is the
 * `fs` folder.
 */
export function getGithubCloneDir(projectId: string): string {
  if (
    !PROJECT_ID_PATTERN.test(projectId) ||
    RESERVED_CLONE_DIR_NAMES.has(projectId.toLowerCase())
  ) {
    throw new Error("Invalid project id for a clone directory");
  }
  return join(getCloneBaseDir(), projectId);
}
