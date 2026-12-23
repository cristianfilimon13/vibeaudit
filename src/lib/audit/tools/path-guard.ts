import { realpath } from "fs/promises";
import { isAbsolute, join, relative, sep } from "path";
import { validateEnv } from "@/lib/env";
import { getCloneBaseDir } from "@/lib/repo/base-dir";

export class FilesystemDisabledError extends Error {
  constructor() {
    super("Filesystem projects are disabled");
    this.name = "FilesystemDisabledError";
  }
}

/**
 * A refusal of `assertPathInRepo`: the path uses a backslash separator
 * (`unsupported_path`), does not exist (`missing`), or resolves outside the
 * repository (`outside_repo`). Any other `realpath` error is thrown as is.
 */
export class RepoPathError extends Error {
  readonly code: "missing" | "outside_repo" | "unsupported_path";

  constructor(code: "missing" | "outside_repo" | "unsupported_path", message: string) {
    super(message);
    this.name = "RepoPathError";
    this.code = code;
  }
}

export async function assertPathInRepo(
  repoPath: string,
  requestedPath = "."
): Promise<string> {
  if (requestedPath.includes("\\")) {
    throw new RepoPathError(
      "unsupported_path",
      `Path '${requestedPath}' uses unsupported separators`
    );
  }

  const resolvedRoot = await realpath(repoPath);
  const requestedAbs = isAbsolute(requestedPath)
    ? requestedPath
    : join(repoPath, requestedPath);
  let resolved: string;
  try {
    resolved = await realpath(requestedAbs);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") {
      throw new RepoPathError("missing", `Path '${requestedPath}' does not exist`);
    }
    throw error;
  }
  // Symlink-safe: both sides have already gone through realpath().
  if (isInsideRepoRoot(resolvedRoot, resolved)) {
    return resolved;
  }

  throw new RepoPathError(
    "outside_repo",
    `Path '${requestedPath}' resolves outside repository`
  );
}

/**
 * The containment rule of a repository read. Pass realpaths on both sides.
 * The root itself counts as inside. Only a `..` segment leaves the root, so a
 * folder named `..config` inside the repository stays inside. The filesystem
 * root check uses `isPathInsideParent`, which refuses such a folder on purpose.
 */
export function isInsideRepoRoot(resolvedRoot: string, resolvedPath: string): boolean {
  const relativePath = relative(resolvedRoot, resolvedPath);
  return (
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

export function toRepoRelative(repoPath: string, resolvedPath: string): string {
  const rel = relative(repoPath, resolvedPath);
  return rel === "" ? "." : rel.split(sep).join("/");
}

export type FilesystemRootErrorCode = "outside_root" | "root_unset" | "root_unresolved";

/**
 * A refusal of `assertFilesystemRepoAllowed` on the allowed root: no root is
 * configured (`root_unset`), a configured bound does not resolve
 * (`root_unresolved`: `FS_PROJECT_ROOT` fails `realpath`, or the clone base
 * directory, `CLONE_BASE_DIR` or the default `./repos`, fails it with anything
 * but ENOENT; the message names the setting and its value, the `realpath` error
 * is the cause), or the path resolves outside the root or inside the clone base
 * directory (`outside_root`). A repo path that does not resolve throws the
 * `realpath` error instead.
 */
export class FilesystemRootError extends Error {
  readonly code: FilesystemRootErrorCode;

  constructor(code: FilesystemRootErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FilesystemRootError";
    this.code = code;
  }
}

async function realpathOfSetting(name: string, value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new FilesystemRootError(
      "root_unresolved",
      `${name} '${value}' cannot be resolved: ${message}`,
      { cause: error }
    );
  }
}

export async function assertFilesystemRepoAllowed(
  repoPath: string
): Promise<string> {
  const env = validateEnv();
  if (!env.ALLOW_FILESYSTEM_PROJECTS) {
    throw new FilesystemDisabledError();
  }

  const fsProjectRoot = env.FS_PROJECT_ROOT?.trim();
  if (!fsProjectRoot) {
    throw new FilesystemRootError(
      "root_unset",
      "FS_PROJECT_ROOT must be configured when filesystem projects are enabled"
    );
  }

  const allowedRoot = await realpathOfSetting("FS_PROJECT_ROOT", fsProjectRoot);
  const resolvedRepoPath = await realpath(repoPath);

  if (!isPathInsideParent(allowedRoot, resolvedRepoPath, { allowEqual: false })) {
    throw new FilesystemRootError(
      "outside_root",
      `Path '${repoPath}' resolves outside the filesystem project root`
    );
  }

  let resolvedCloneBaseDir: string | null = null;
  try {
    resolvedCloneBaseDir = await realpathOfSetting("CLONE_BASE_DIR", getCloneBaseDir());
  } catch (error) {
    // A clone base dir not created yet holds no project: nothing to refuse.
    const code = (error as { cause?: { code?: string } }).cause?.code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  // A directory named "..repo" is still inside the clone base. Only a
  // complete ".." segment escapes it.
  if (resolvedCloneBaseDir && isInsideRepoRoot(resolvedCloneBaseDir, resolvedRepoPath)) {
    throw new FilesystemRootError(
      "outside_root",
      "Filesystem projects cannot point inside the clone base directory"
    );
  }

  return resolvedRepoPath;
}

/**
 * The inside-parent rule of `assertFilesystemRepoAllowed`. Pass realpaths on
 * both sides. Every relative path that starts with ".." counts as outside, a
 * folder named `..foo` included. The filesystem folder browser
 * (src/lib/repo/fs-browse.ts) uses this rule too, so it never offers a folder
 * that project creation refuses.
 */
export function isPathInsideParent(
  parentPath: string,
  childPath: string,
  options: { allowEqual: boolean }
): boolean {
  const relativePath = relative(parentPath, childPath);

  if (relativePath === "") {
    return options.allowEqual;
  }

  return !relativePath.startsWith("..") && !isAbsolute(relativePath);
}
