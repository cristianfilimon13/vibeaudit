import { randomUUID } from "node:crypto";
import { getRedisConnection } from "@/lib/queue/client";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import type { AuditDomain } from "@/generated/prisma";
import { isAuditOnePhase, type AuditOnePhase } from "@/lib/audit/audit-one-phases";

// Distributed concurrency guard for single-domain audits. A module-level Map
// only excludes within one process; across multiple workers it lets parallel
// single-domain runs hit the same project (untracked duplicate findings).
// `runSingleDomain` reuses the last COMPLETED run without flipping its status,
// so a DB guard on AuditRun.status can't detect it — hence a Redis lock.
//
// Key: `audit-one:lock:{projectId}`. Value: JSON { domain, startedAt, userId,
// token, runId?, phase?, phaseStartedAt? }, plus { error, failedAt, runId } once
// the re-audit fails. Acquired atomically (free OR holding a terminal failed
// marker), with a PX TTL so a crashed process auto-releases.
//
// Owner token: every mutation (release / renew / mark-failed) is owner-checked
// against the token written at acquire time. Without it, a run that overruns the
// TTL — its lock auto-expired and a *new* run already acquired a fresh lock —
// would on completion DEL the new run's lock, letting a third run start
// concurrently (the exact condition the lock prevents). The caller also
// renews the lock on an interval while the audit runs, so a slow audit doesn't
// lose its lock mid-flight; the TTL only fires once the holding process dies.
const LOCK_PREFIX = "audit-one:lock:";

// Acquire-or-replace-failed: take the lock if it's free, OR if it currently
// holds a terminal `failed` marker. The failed marker only reports the last
// re-audit's failure to the domain page; a fresh audit replaces it. A live
// *auditing* lock (no `error`) still blocks. Atomic so the replace+acquire
// can't race a concurrent acquire.
const ACQUIRE_LUA = `
local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, val = pcall(cjson.decode, raw)
  if not (ok and val.error) then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`;

// Compare-and-act Lua scripts. cjson is bundled with Redis. Each one no-ops
// unless the live lock value carries the caller's token, so a late release from
// an overrun run can never touch a newer run's lock.
const RELEASE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, val = pcall(cjson.decode, raw)
if ok and val.token == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

// A failed marker keeps the owner's token. The worker's renew timer can fire
// after the failure; it must not put a TTL back on the marker.
const RENEW_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, val = pcall(cjson.decode, raw)
if ok and val.token == ARGV[1] and not val.error then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

// Turn the owner's live lock into a failed marker. The marker keeps the
// re-audit's startedAt, drops its phase, and records the error, the failure
// time and the run. A plain SET drops the TTL: the marker stays until the next
// re-audit takes the lock or the user dismisses it. A TTL lost the failure
// whenever no domain page polled in time.
const MARK_FAILED_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, val = pcall(cjson.decode, raw)
if ok and val.token == ARGV[1] then
  val.error = ARGV[2]
  val.failedAt = tonumber(ARGV[3])
  val.runId = ARGV[4]
  val.phase = nil
  val.phaseStartedAt = nil
  redis.call('SET', KEYS[1], cjson.encode(val))
  return 1
end
return 0
`;

// Delete the key only while it holds the failed marker the caller names by its
// startedAt (ARGV[1]; empty names a marker with no startedAt). A dismiss that
// races a fresh acquire must not delete the new re-audit's live lock, and a
// dismiss of an older failure must not delete a newer one nobody has seen.
const DISMISS_FAILED_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, val = pcall(cjson.decode, raw)
if not (ok and val.error) then return 0 end
local startedAt = val.startedAt
if startedAt == cjson.null then startedAt = nil end
if startedAt ~= tonumber(ARGV[1]) then return 0 end
return redis.call('DEL', KEYS[1])
`;

// Merge the worker's current phase into the owner's live lock. The value keeps
// its startedAt and token, and KEEPTTL keeps the expiry that acquire and renew
// set. A failed marker is terminal: a late phase write must not turn it back
// into a running lock.
const SET_PHASE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, val = pcall(cjson.decode, raw)
if ok and val.token == ARGV[1] and not val.error then
  val.phase = ARGV[2]
  val.phaseStartedAt = tonumber(ARGV[3])
  redis.call('SET', KEYS[1], cjson.encode(val), 'KEEPTTL')
  return 1
end
return 0
`;

interface AuditOneLockValue {
  domain: AuditDomain;
  startedAt: number;
  userId: string;
  token: string;
  error?: string;
  /** Epoch ms of the failure; set with `error`. */
  failedAt?: number;
  /** The run the re-audit re-scores: set at acquire when the caller names it, and with `error`. */
  runId?: string;
  /** Written by the worker; absent while the job waits in the queue. */
  phase?: string;
  phaseStartedAt?: number;
}

export type AuditOneLockState =
  | { status: "idle" }
  | {
      status: "auditing";
      domain: AuditDomain;
      /** The run the re-audit re-scores. Null when the launch named none. */
      runId: string | null;
      /**
       * Epoch ms of the acquire. It tells two re-audits apart: the next one can
       * take the lock between two polls of the domain page.
       */
      startedAt: number;
      /** Seconds since the re-audit was launched. */
      elapsed: number;
      /** Null while the job waits in the queue. */
      phase: AuditOnePhase | null;
      /** Seconds since the current phase started; null with no phase. */
      phaseElapsed: number | null;
    }
  | {
      status: "failed";
      domain: AuditDomain;
      error: string;
      /** The run the re-audit re-scored. Null on a marker written before it was recorded. */
      runId: string | null;
      /** Epoch ms of the re-audit's start. */
      startedAt: number | null;
      /** Epoch ms of the failure. Null on a marker written before it was recorded. */
      failedAt: number | null;
    };

/** The lock could not be read, so nobody knows whether a re-audit is active. */
export class AuditOneLockUnreadableError extends Error {
  constructor(projectId: string, cause: unknown) {
    super(`Could not read the single-domain audit lock of project ${projectId}`, { cause });
    this.name = "AuditOneLockUnreadableError";
  }
}

function lockKey(projectId: string): string {
  return `${LOCK_PREFIX}${projectId}`;
}

/**
 * Try to acquire the lock for a project. Returns the owner `token` if acquired
 * (caller may start the audit and must pass the token to renew/release), or
 * `null` if another audit is actively holding it. A `failed` marker left by a
 * prior re-audit is replaced, so a failure never blocks a fresh audit.
 *
 * Refuse when Redis cannot confirm acquisition. After releasing the project
 * lock, this reservation alone protects the gap before the worker starts.
 */
export async function acquireAuditOneLock(
  projectId: string,
  payload: { domain: AuditDomain; userId: string; runId?: string }
): Promise<string | null> {
  const token = randomUUID();
  const value: AuditOneLockValue = {
    domain: payload.domain,
    userId: payload.userId,
    runId: payload.runId,
    token,
    startedAt: Date.now(),
  };

  try {
    const redis = getRedisConnection();
    const pending = redis.eval(
      ACQUIRE_LUA,
      1,
      lockKey(projectId),
      JSON.stringify(value),
      String(validateEnv().AUDIT_ONE_LOCK_TTL_MS)
    );
    const result = await withTimeout(pending, REDIS_TIMEOUT_MS);
    return result === 1 ? token : null;
  } catch (error) {
    log.warn("audit_one_lock_redis_unavailable", {
      projectId,
      op: "acquire",
      error: error instanceof Error ? error.message : String(error),
    });
    // Redis may still execute a queued command after the timeout. The
    // token-checked release is ordered behind it on the same connection.
    void releaseAuditOneLock(projectId, token);
    throw error;
  }
}

/**
 * Extend the lock TTL while the audit is still running, but only if we still own
 * it (token match). Best-effort — a Redis error or a lost lock simply no-ops.
 */
export async function renewAuditOneLock(
  projectId: string,
  token: string
): Promise<void> {
  try {
    const redis = getRedisConnection();
    await withTimeout(redis.eval(
      RENEW_LUA,
      1,
      lockKey(projectId),
      token,
      String(validateEnv().AUDIT_ONE_LOCK_TTL_MS)
    ), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("audit_one_lock_redis_unavailable", {
      projectId,
      op: "renew",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Record the phase the re-audit is in, so the domain page can show its steps.
 * Owner-checked, keeps the TTL, never touches a failed marker. Best-effort like
 * renew: a Redis error or a lost lock only costs the progress display.
 */
export async function setAuditOneLockPhase(
  projectId: string,
  token: string,
  phase: AuditOnePhase
): Promise<void> {
  try {
    const redis = getRedisConnection();
    await withTimeout(redis.eval(
      SET_PHASE_LUA,
      1,
      lockKey(projectId),
      token,
      phase,
      String(Date.now())
    ), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("audit_one_lock_redis_unavailable", {
      projectId,
      op: "set-phase",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Release the lock (on success). Owner-checked: only deletes the key if it still
 * carries our token, so an overrun run can't wipe a newer run's lock.
 */
export async function releaseAuditOneLock(
  projectId: string,
  token: string
): Promise<void> {
  try {
    const redis = getRedisConnection();
    await withTimeout(redis.eval(RELEASE_LUA, 1, lockKey(projectId), token), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("audit_one_lock_redis_unavailable", {
      projectId,
      op: "release",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Remove the failed marker the user dismissed, named by its `startedAt` (null
 * for a marker that has none). Never touches a live lock or a different
 * failure. Returns whether the failure was removed. A Redis error propagates:
 * the user asked for this, so the route reports it and the failure stays
 * visible.
 */
export async function dismissAuditOneFailure(
  projectId: string,
  startedAt: number | null
): Promise<boolean> {
  const redis = getRedisConnection();
  const removed = (await redis.eval(
    DISMISS_FAILED_LUA,
    1,
    lockKey(projectId),
    startedAt === null ? "" : String(startedAt)
  )) as number;
  return removed === 1;
}

/**
 * Record a failure in the lock value. The failed marker has no TTL: every GET
 * reports it until the next re-audit replaces it or the user dismisses it.
 * Owner-checked: only overwrites if we still hold the lock, so a late failure
 * from an overrun run can't clobber a newer run's lock.
 */
export async function markAuditOneLockFailed(
  projectId: string,
  token: string,
  payload: { domain: AuditDomain; userId: string; runId: string; error: string }
): Promise<void> {
  try {
    const redis = getRedisConnection();
    await withTimeout(redis.eval(
      MARK_FAILED_LUA,
      1,
      lockKey(projectId),
      token,
      payload.error,
      String(Date.now()),
      payload.runId
    ), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("audit_one_lock_redis_unavailable", {
      projectId,
      op: "mark-failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Read the lock: `idle` (no lock), `auditing` (held, with elapsed seconds and the
 * current phase), or `failed` (the last re-audit failed). A read never changes
 * the lock. Throws `AuditOneLockUnreadableError` when the state cannot be
 * established, also when Redis does not answer in time. For a caller that must not start work next to a re-audit.
 */
export async function readAuditOneLockStrict(
  projectId: string
): Promise<AuditOneLockState> {
  try {
    const redis = getRedisConnection();
    const raw = await withTimeout(redis.get(lockKey(projectId)), REDIS_TIMEOUT_MS);
    if (!raw) return { status: "idle" };

    const value = JSON.parse(raw) as AuditOneLockValue;
    if (value.error) {
      return {
        status: "failed",
        domain: value.domain,
        error: value.error,
        runId: typeof value.runId === "string" ? value.runId : null,
        startedAt: typeof value.startedAt === "number" ? value.startedAt : null,
        failedAt: typeof value.failedAt === "number" ? value.failedAt : null,
      };
    }
    const now = Date.now();
    const phase = isAuditOnePhase(value.phase) ? value.phase : null;
    return {
      status: "auditing",
      domain: value.domain,
      runId: typeof value.runId === "string" ? value.runId : null,
      startedAt: value.startedAt,
      elapsed: Math.round((now - value.startedAt) / 1000),
      phase,
      phaseElapsed:
        phase && typeof value.phaseStartedAt === "number"
          ? Math.round((now - value.phaseStartedAt) / 1000)
          : null,
    };
  } catch (error) {
    throw new AuditOneLockUnreadableError(projectId, error);
  }
}

/**
 * Read the lock to report status. Fail-open to `idle` on Redis error so the UI
 * never wedges.
 */
export async function readAuditOneLock(
  projectId: string
): Promise<AuditOneLockState> {
  try {
    return await readAuditOneLockStrict(projectId);
  } catch (error) {
    const cause = error instanceof AuditOneLockUnreadableError ? error.cause : error;
    log.warn("audit_one_lock_redis_unavailable", {
      projectId,
      op: "read",
      error: cause instanceof Error ? cause.message : String(cause),
    });
    return { status: "idle" };
  }
}
