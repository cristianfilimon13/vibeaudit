/**
 * predev cleanup — kills any leftover dev processes before `npm run dev` starts.
 *
 * Two classes of strays accumulate across dev restarts:
 *   1. Orphaned BullMQ workers (`scripts/worker.ts`) of THIS checkout, left behind
 *      when a previous `tsx --watch` parent died without taking its child down.
 *      Limit: a nested checkout with no node_modules of its own (a git worktree
 *      under `<root>/worktrees/<name>`) runs the root's tsx, so its worker matches
 *      the root's pattern — run `npm install` in the worktree to isolate it.
 *   2. A `next dev` still holding port 3135.
 *
 * We SIGTERM them, wait for a graceful exit, then SIGKILL whatever is left — so by
 * the time the new worker boots, the singleton guard sees a clean slate.
 */

import { execFileSync, execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 3135;

/** Escape a literal string for use inside a POSIX extended regex (pgrep -f). */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Any other checkout that runs its worker as `scripts/worker.ts` (a relative path)
// would match a bare `scripts/worker.ts` pattern too, and lose its worker. The
// absolute project path only shows up in the worker's argv via this checkout's tsx
// (`<root>/node_modules/.bin/tsx`, `<root>/node_modules/tsx/dist/…`), so the pattern
// is anchored on `<root>/node_modules/`. The trailing slash keeps one root from
// matching a longer sibling root (`/src/app/` vs `/src/app-2/`).
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_PATTERN = `${escapeRegExp(PROJECT_ROOT)}/node_modules/.*scripts/worker\\.ts`;

/** Return PIDs (excluding this process) matching a pgrep -f pattern. */
function pgrep(pattern) {
  try {
    // execFileSync, not a shell: the pattern holds regex escapes and a path that
    // must reach pgrep verbatim.
    return execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" })
      .split("\n")
      .map((s) => Number(s.trim()))
      .filter((pid) => pid && pid !== process.pid);
  } catch {
    return []; // pgrep exits non-zero when nothing matches
  }
}

/** Return the PID(s) listening on a TCP port. */
function pidsOnPort(port) {
  try {
    return execSync(`lsof -ti tcp:${port}`, { encoding: "utf8" })
      .split("\n")
      .map((s) => Number(s.trim()))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // exists but owned by another user
  }
}

function signal(pid, sig) {
  try {
    process.kill(pid, sig);
  } catch {
    /* already gone */
  }
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const targets = new Set([...pgrep(WORKER_PATTERN), ...pidsOnPort(PORT)]);

if (targets.size === 0) {
  console.log("[predev] No stale dev processes found.");
} else {
  console.log(`[predev] Stopping ${targets.size} stale dev process(es): ${[...targets].join(", ")}`);
  for (const pid of targets) signal(pid, "SIGTERM");

  // Give them up to ~3s to shut down gracefully, then force-kill leftovers.
  for (let i = 0; i < 15 && [...targets].some(isAlive); i++) await sleep(200);
  for (const pid of targets) {
    if (isAlive(pid)) {
      console.log(`[predev] Force-killing pid ${pid}`);
      signal(pid, "SIGKILL");
    }
  }
  console.log("[predev] Clean slate.");
}
