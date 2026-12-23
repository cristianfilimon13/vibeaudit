/**
 * Standalone BullMQ audit worker process.
 *
 * Usage:
 *   npx tsx scripts/worker.ts
 *   npm run worker
 */

import "dotenv/config";
// Tag every log line from this process with `service: "worker"`. Imported before
// any module that loads the logger so its `defaultMeta` resolves correctly.
import "./worker-boot-env";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startAuditWorker } from "../src/lib/queue/audit-worker";
import { startGraphIndexWorker } from "../src/lib/queue/graph-index-worker";
import { startPromptGenerationWorker } from "../src/lib/queue/prompt-generation-worker";
import { startRepoCloneWorker } from "../src/lib/queue/repo-clone-worker";
import { startWatchdogWorker } from "../src/lib/queue/watchdog-worker";
import { startRetentionWorker } from "../src/lib/queue/retention-worker";
import { installWorkerShutdown } from "../src/lib/queue/worker-shutdown";
import { validateEnv } from "../src/lib/env";
import { log } from "../src/lib/logger";
import { SENTRY_SHARED_OPTIONS } from "../src/lib/sentry/options";
import * as Sentry from "@sentry/nextjs";

// Fail-fast on a misconfigured environment before any queue worker starts. A bad
// prod env (e.g. missing REDIS_URL / REDIS_PASSWORD, dev signing secret under
// enforce mode) must kill the process loudly rather than let the worker come up
// half-broken and silently process nothing.
try {
  validateEnv();
} catch (error) {
  log.error("[Worker] Fatal env validation error — exiting", {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
}

// Sentry does NOT auto-init in a non-Next process — the worker is the most
// failure-prone surface and has zero remote visibility without this explicit
// init. Gated on SENTRY_DSN (unset → no-op). Runs after env validation so a
// misconfigured worker exits before we bother wiring error capture. Same
// options as the app: no credentials, no query strings.
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    tracesSampleRate: 0.1,
    ...SENTRY_SHARED_OPTIONS,
  });
}

// Flipped true once every worker has started. Until then an uncaught error is a
// boot/config failure → exit(1). After boot, transient runtime errors (e.g. a
// brief Redis blip) are logged but kept alive so a single hiccup doesn't take
// the worker down.
let booted = false;

function ensureLocalBinOnPath() {
  const localBin = path.join(os.homedir(), ".local", "bin");
  const entries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (!entries.includes(localBin)) {
    process.env.PATH = [localBin, ...entries].join(path.delimiter);
  }
}

ensureLocalBinOnPath();

/**
 * Dev-only singleton guard.
 *
 * In development we run exactly one worker per machine; piling up duplicates
 * (e.g. from leftover `tsx --watch` children) means the same BullMQ jobs get
 * processed twice. A PID-file lock with a liveness check keeps a single live
 * instance: if another worker is already alive we bow out cleanly.
 *
 * NOT enforced in production — running N worker processes there is a legitimate
 * horizontal-scaling pattern and BullMQ is built for it.
 */
function acquireDevSingletonLock() {
  if (process.env.NODE_ENV === "production") return;

  const pidFile = path.join(process.cwd(), ".worker.pid");
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM"; // alive, owned by another user
    }
  };

  try {
    const existing = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (existing && existing !== process.pid && isAlive(existing)) {
      log.warn(
        "[Worker] Another worker is already running; exiting to keep a single instance.",
        { existingPid: existing },
      );
      process.exit(0);
    }
  } catch {
    /* no/unreadable pid file → we are the first */
  }

  fs.writeFileSync(pidFile, String(process.pid));
  // Only remove the lock if it is still ours (avoid a dying predecessor deleting our claim).
  process.on("exit", () => {
    try {
      if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(pidFile);
    } catch {
      /* already gone */
    }
  });
}

acquireDevSingletonLock();

// Boot/config errors must exit(1) (caught before `booted`); transient runtime
// errors after boot are logged but kept alive — a brief Redis blip shouldn't
// take the worker down (BullMQ handles ioredis reconnects internally).
process.on("uncaughtException", (err) => {
  log.error("[Worker] Uncaught exception", {
    error: err.message,
    stack: err.stack,
    booted,
  });
  Sentry.captureException(err);
  // Flush Sentry (bounded wait) before a boot-failure exit so the event isn't
  // lost. No-op if Sentry is uninitialised — flush resolves immediately.
  if (!booted) void Sentry.flush(2000).finally(() => process.exit(1));
});
process.on("unhandledRejection", (err) => {
  log.error("[Worker] Unhandled rejection", {
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
    booted,
  });
  Sentry.captureException(err);
  if (!booted) void Sentry.flush(2000).finally(() => process.exit(1));
});

log.info("[Worker] Starting workers...");

const auditWorker = startAuditWorker();
const promptWorker = startPromptGenerationWorker();
const repoCloneWorker = startRepoCloneWorker();
const graphIndexWorker = startGraphIndexWorker();
const watchdogWorker = startWatchdogWorker();
const retentionWorker = startRetentionWorker();

auditWorker.on("ready", () => {
  log.info("[Worker] Audit worker ready — queue 'audit-runs'");
});

promptWorker.on("ready", () => {
  log.info("[Worker] Prompt generation worker ready — queue 'prompt-generation'");
});

repoCloneWorker.on("ready", () => {
  log.info("[Worker] Repo clone worker ready — queue 'repo-clone'");
});

graphIndexWorker.on("ready", () => {
  log.info("[Worker] Graph index worker ready — queue 'graph-index'");
});

watchdogWorker.on("ready", () => {
  log.info("[Worker] Watchdog worker ready — queue 'watchdog'");
});

retentionWorker.on("ready", () => {
  log.info("[Worker] Retention worker ready — queue 'retention'");
});

// Watchdog is deliberately excluded: it scans every 5 min and has its own
// completed/failed handlers in watchdog-worker.ts (completed at debug, plus an
// hourly Heartbeat rollup). A generic per-job `info` line here would re-introduce
// the ~288/day flood.
for (const [name, w] of [
  ["Audit", auditWorker],
  ["Prompt", promptWorker],
  ["RepoClone", repoCloneWorker],
  ["GraphIndex", graphIndexWorker],
  ["Retention", retentionWorker],
] as const) {
  w.on("completed", (job) => {
    log.info(`[${name}] Job completed`, { jobId: job.id });
  });
  w.on("failed", (job, error) => {
    log.error(`[${name}] Job failed`, {
      jobId: job?.id,
      error: error.message,
      stack: error.stack,
    });
  });
}

// All workers constructed and wired — past the boot phase. From here, uncaught
// errors are treated as transient and the process stays alive.
booted = true;

// Graceful shutdown on SIGINT, SIGTERM and SIGHUP. Forced close: an hour-long
// CLI audit job must not hold the exit, where the live CLI process groups are
// killed. The watchdog re-queues the run.
installWorkerShutdown([
  auditWorker,
  promptWorker,
  repoCloneWorker,
  graphIndexWorker,
  watchdogWorker,
  retentionWorker,
]);
