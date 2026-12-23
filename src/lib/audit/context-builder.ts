import { runGitInGroup } from "@/lib/github/git-process";
import { readFile, stat, realpath } from "fs/promises";
import { join, relative, extname } from "path";
import { log } from "@/lib/logger";
import { AuditDomain } from "@/generated/prisma";
import { isInsideRepoRoot } from "@/lib/audit/tools/path-guard";
import { isFsWorkingCopyPath } from "@/lib/repo/fs-working-copy";

const MAX_CONTEXT_CHARS = 200_000;
const CHECKOUT_TIMEOUT_MS = 10 * 60_000;

const DOMAIN_FILE_PATTERNS: Record<string, RegExp[]> = {
  [AuditDomain.SECURITY]: [
    /auth/i, /middleware/i, /\.env\.(example|template|sample)/i, /config/i, /crypto/i,
    /password/i, /session/i, /token/i, /csrf/i,
  ],
  [AuditDomain.ARCHITECTURE]: [
    /src\/app/i, /src\/lib/i, /src\/components/i, /layout/i,
    /route\.ts/i, /page\.tsx/i, /schema\.prisma/i,
  ],
  [AuditDomain.PERFORMANCE]: [
    /route\.ts/i, /page\.tsx/i, /prisma/i, /cache/i,
    /query/i, /index/i, /bundle/i,
  ],
  [AuditDomain.TESTING]: [
    /test/i, /spec/i, /vitest/i, /playwright/i, /jest/i,
    /setup/i, /fixture/i, /mock/i,
  ],
  [AuditDomain.DEPENDENCIES]: [
    /package\.json/i, /package-lock/i, /node_modules/i,
    /tsconfig/i, /\.config\./i,
  ],
  [AuditDomain.DEVOPS]: [
    /docker/i, /\.github/i, /ci/i, /deploy/i, /nginx/i,
    /Dockerfile/i, /compose/i, /\.env\.(example|template|sample)/i,
  ],
  [AuditDomain.CODE_QUALITY]: [
    /\.ts$/i, /\.tsx$/i, /eslint/i, /prettier/i, /lint/i,
  ],
  [AuditDomain.API_DOCUMENTATION]: [
    /route\.ts/i, /api/i, /swagger/i, /openapi/i, /\.md$/i,
    /schema/i, /endpoint/i,
  ],
  [AuditDomain.INTEGRATIONS]: [
    /api/i, /client/i, /sdk/i, /webhook/i, /integration/i,
    /external/i, /third-party/i, /fetch/i,
  ],
  [AuditDomain.LOGGING]: [
    /log/i, /logger/i, /winston/i, /pino/i, /monitor/i,
    /trace/i, /observ/i, /sentry/i,
  ],
  [AuditDomain.SYSTEM_GUIDE]: [
    /readme/i, /\.md$/i, /docs/i, /guide/i, /setup/i,
    /config/i, /env/i,
  ],
  [AuditDomain.ERROR_HANDLING]: [
    /error/i, /catch/i, /boundary/i, /handler/i,
    /route\.ts/i, /middleware/i,
  ],
  [AuditDomain.DATA_MANAGEMENT]: [
    /prisma/i, /schema/i, /migration/i, /seed/i,
    /database/i, /model/i,
  ],
  [AuditDomain.SCALABILITY]: [
    /queue/i, /redis/i, /cache/i, /pool/i,
    /rate-limit/i, /pagination/i,
  ],
};

const DEFAULT_PATTERNS = [/src\//i, /prisma\//i, /package\.json/i];

const IGNORED_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".woff", ".woff2",
  ".ttf", ".eot", ".mp3", ".mp4", ".webm", ".zip", ".tar", ".gz",
  ".lock", ".map",
]);

const IGNORED_DIRS = new Set([
  "node_modules", ".next", ".git", "dist", "build", "coverage",
  ".husky", "public",
]);

const ALLOWED_DOT_DIRS = new Set([".github"]);
const ALLOWED_DOT_FILES = new Set([".env.example", ".env.template", ".env.sample"]);

export interface ContextSession {
  filesByRepo: Map<string, Promise<string[]>>;
  // Tracks in-flight checkouts as awaitable promises, not a
  // started-not-completed Set. Concurrent callers sharing a session await the
  // same promise so none reads files from a worktree mid-checkout.
  checkoutPromises: Map<string, Promise<void>>;
}

export function createContextSession(): ContextSession {
  return {
    filesByRepo: new Map(),
    checkoutPromises: new Map(),
  };
}

async function isGitWorkTree(repoPath: string): Promise<boolean> {
  try {
    await stat(join(repoPath, ".git"));
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    throw error;
  }
}

export async function buildContext(
  repoPath: string,
  domain: AuditDomain,
  branch: string,
  options?: { maxChars?: number; session?: ContextSession; signal?: AbortSignal }
): Promise<string> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const maxChars = options?.maxChars ?? MAX_CONTEXT_CHARS;
  const session = options?.session;

  const checkoutKey = `${repoPath}@${branch}`;

  // In a filesystem working copy, a failed checkout stops the
  // operation. The copy is rebuilt on the project's branch for every run, so a
  // failure is a real error, and falling back to the current branch would audit
  // a branch other than the project's. A GitHub clone keeps the fallback: it is
  // single-branch at the branch it was cloned on, and a later branch change
  // does not re-clone it. A non-git directory (the working copy of a non-git
  // filesystem source) has no branch to check out. The `.git` test is on
  // `repoPath` itself, so a copy that sits inside some other repo never checks
  // out that repo's branch.
  const runCheckout = async (): Promise<void> => {
    if (!(await isGitWorkTree(repoPath))) return;
    signal?.throwIfAborted();
    // Single-prompt generation can have a lock signal but no run deadline.
    const deadline = AbortSignal.timeout(CHECKOUT_TIMEOUT_MS);
    const checkoutSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      if (branch.startsWith("-")) throw new Error("Invalid branch");
      await runGitInGroup(["-c", "core.symlinks=false", "checkout", branch, "--"], {
        cwd: repoPath,
        signal: checkoutSignal,
      });
      checkoutSignal.throwIfAborted();
    } catch (error) {
      // Never fall back to a branch after interrupting a checkout.
      checkoutSignal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      if (!isFsWorkingCopyPath(repoPath)) {
        log.warn("[ContextBuilder] Failed to checkout branch, using current", {
          branch,
          repoPath,
          error: reason,
        });
        return;
      }
      log.warn("[ContextBuilder] Failed to checkout branch in the working copy", {
        branch,
        repoPath,
        error: reason,
      });
      // The message reaches the user (prompt generation, the run's error), so
      // it names no server path and no git output: both are in the log.
      throw new Error(`Failed to checkout branch "${branch}" in the project's working copy`, {
        cause: error,
      });
    }
  };

  if (session) {
    // First caller starts the checkout and caches the in-flight promise;
    // concurrent callers await the SAME promise and only read files once it
    // settles. A failed checkout rejects that promise, so every awaiter fails
    // with the same error and none reads a worktree on the wrong branch.
    // The settled entry stays cached for the session so a late caller never
    // re-triggers the checkout (which would re-open the race).
    let checkoutPromise = session.checkoutPromises.get(checkoutKey);
    if (!checkoutPromise) {
      checkoutPromise = runCheckout();
      session.checkoutPromises.set(checkoutKey, checkoutPromise);
    }
    await checkoutPromise;
  } else {
    await runCheckout();
  }

  signal?.throwIfAborted();
  const allFiles = await getRepoFiles(repoPath, session);
  const patterns = DOMAIN_FILE_PATTERNS[domain] || DEFAULT_PATTERNS;

  const relevantFiles = allFiles.filter((f) =>
    patterns.some((p) => p.test(f))
  );

  const generalFiles = allFiles.filter(
    (f) =>
      (f === "package.json" ||
        f === "tsconfig.json" ||
        f.endsWith("schema.prisma")) &&
      !relevantFiles.includes(f)
  );

  const filesToRead = [...new Set([...generalFiles, ...relevantFiles])];

  let context = "";
  for (const filePath of filesToRead) {
    signal?.throwIfAborted();
    if (context.length >= maxChars) break;

    try {
      const fullPath = join(repoPath, filePath);
      const fileStat = await stat(fullPath);
      if (fileStat.size > 100_000) continue;

      const content = await readFile(fullPath, "utf-8");
      const entry = `\n--- ${filePath} ---\n${content}\n`;

      if (context.length + entry.length > maxChars) break;
      context += entry;
    } catch {
      continue;
    }
  }

  log.info("[ContextBuilder] Built context", {
    domain,
    filesIncluded: filesToRead.length,
    contextLength: context.length,
  });

  return context;
}

async function getRepoFiles(
  repoPath: string,
  session?: ContextSession
): Promise<string[]> {
  if (!session) {
    return listRepoFiles(repoPath);
  }

  let cached = session.filesByRepo.get(repoPath);
  if (!cached) {
    cached = listRepoFiles(repoPath);
    session.filesByRepo.set(repoPath, cached);
  }

  return cached;
}

/**
 * The repo walker: repo-relative paths, sorted. Also the expected file set of
 * the compiled checklist (profile, trial copy, scan manifest).
 */
export async function listRepoFiles(repoPath: string): Promise<string[]> {
  const files: string[] = [];
  const resolvedRoot = await realpath(repoPath);

  async function walk(dir: string) {
    const { readdir } = await import("fs/promises");
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".")) {
        const allowDotEntry = entry.isDirectory()
          ? ALLOWED_DOT_DIRS.has(entry.name)
          : ALLOWED_DOT_FILES.has(entry.name);
        // Real .env files remain excluded on purpose so secrets never enter prompt context.
        if (!allowDotEntry) continue;
      }

      const fullPath = join(dir, entry.name);

      // Prevent path traversal via symlinks
      try {
        const resolved = await realpath(fullPath);
        if (!isInsideRepoRoot(resolvedRoot, resolved)) {
          log.warn("[ContextBuilder] Skipping path outside repo", {
            path: fullPath,
            resolved,
          });
          continue;
        }
      } catch {
        continue; // Skip broken symlinks
      }

      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (!IGNORED_EXTENSIONS.has(ext)) {
          const relPath = relative(repoPath, fullPath);
          files.push(relPath);
        }
      }
    }
  }

  await walk(repoPath);
  return files.sort();
}
