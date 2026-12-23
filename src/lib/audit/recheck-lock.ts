import { randomUUID } from "node:crypto";
import { getRedisConnection } from "@/lib/queue/client";
import { log } from "@/lib/logger";
import { raceAbort } from "@/lib/race-abort";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";

// Idempotency: a per-run lock that stops two concurrent manual
// re-checks (double-click / retry) from both spending LLM credit on the same
// run. Lighter than audit-one-lock — no failed-state marker, since the route
// applies verdicts in a single post-result transaction (a lost re-check never
// partially mutates findings; the only cost of a duplicate is wasted spend).
//
// Key: `recheck:lock:{runId}`, value = an owner token, short PX TTL so a crashed
// request auto-releases. Release is owner-checked so an overrun request whose
// lock already expired (and was re-acquired by a newer request) can't DEL the
// newer lock. The holder renews the lock while it works: a fetch or a bulk
// re-check outlives one TTL.
const LOCK_PREFIX = "recheck:lock:";
export const RECHECK_LOCK_TTL_MS = 120_000;
// Three renewals fit in one TTL, so a single failed one does not cost the lock.
const RENEW_INTERVAL_MS = RECHECK_LOCK_TTL_MS / 3;
// The holder counts the lock as lost this long before Redis can give it away. The
// margin outlasts a verdict transaction (Prisma: 2 s wait + 5 s timeout), so one
// that saw the lock held commits before another re-check can start.
export const RECHECK_LEASE_MARGIN_MS = 10_000;

const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const RENEW_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

export interface RecheckLease {
  token: string;
  /**
   * Epoch ms until which the lock is ours without a renewal. Null when Redis was
   * unavailable at the acquire: the re-check may run, but nothing is locked.
   */
  expiresAt: number | null;
}

/** The re-check no longer owns its lock: another re-check of the run may be working. */
export class RecheckLockLostError extends Error {
  constructor(runId: string) {
    super(`The re-check of run ${runId} lost its lock`);
    this.name = "RecheckLockLostError";
  }
}

function lockKey(runId: string): string {
  return `${LOCK_PREFIX}${runId}`;
}

/**
 * Try to acquire the per-run re-check lock. Returns a lease when acquired (caller
 * renews it with `startRecheckLockRenewal` and passes its token to
 * `releaseRecheckLock`), or `null` when another re-check is already in flight for
 * this run.
 *
 * Fail-open: if Redis is unavailable or does not answer in time we allow the re-check (return a lease that
 * holds no lock) and warn — consistent with the rate-limit / audit-one-lock
 * fail-open policy. The rate limit + single-transaction apply still bound the
 * blast radius. A caller that needs the lock checks `expiresAt`.
 */
export async function acquireRecheckLock(runId: string): Promise<RecheckLease | null> {
  const token = randomUUID();
  // Taken before the call: Redis starts the TTL later, never earlier.
  const requestedAt = Date.now();
  try {
    const redis = getRedisConnection();
    const result = await withTimeout(
      redis.set(lockKey(runId), token, "PX", RECHECK_LOCK_TTL_MS, "NX"),
      REDIS_TIMEOUT_MS
    );
    return result === "OK" ? { token, expiresAt: requestedAt + RECHECK_LOCK_TTL_MS } : null;
  } catch (error) {
    log.warn("recheck_lock_redis_unavailable", {
      runId,
      op: "acquire",
      error: error instanceof Error ? error.message : String(error),
    });
    return { token, expiresAt: null };
  }
}

export interface RecheckLockRenewal {
  /** Aborts with a `RecheckLockLostError` when the lock is lost. */
  signal: AbortSignal;
  /** Renews the lock now; throws `RecheckLockLostError` when it is lost. */
  assertHeld: () => Promise<void>;
  stop: () => void;
}

/**
 * Keeps the lock while the re-check works. The lock is lost when Redis says that
 * the token no longer owns it, or when no renewal succeeded until the TTL is almost
 * over (`RECHECK_LEASE_MARGIN_MS`). Redis errors before that are tolerated: nobody
 * else can take the lock yet.
 *
 * The lapse has its own timer: the shared Redis connection queues commands while
 * it reconnects, so a renewal can hang instead of failing.
 */
export function startRecheckLockRenewal(
  runId: string,
  lease: RecheckLease
): RecheckLockRenewal {
  const controller = new AbortController();
  const { signal } = controller;
  if (lease.expiresAt === null) {
    return { signal, assertHeld: async () => {}, stop: () => {} };
  }

  let stopped = false;
  let lapseTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | null = null;

  const stop = () => {
    stopped = true;
    clearInterval(renewTimer);
    clearTimeout(lapseTimer);
  };
  const lose = () => {
    stop();
    controller.abort(new RecheckLockLostError(runId));
  };
  const holdUntil = (expiresAt: number) => {
    clearTimeout(lapseTimer);
    const lostAt = expiresAt - RECHECK_LEASE_MARGIN_MS;
    lapseTimer = setTimeout(lose, Math.max(0, lostAt - Date.now()));
  };

  const sendRenewal = async () => {
    const sentAt = Date.now();
    try {
      const renewed = (await getRedisConnection().eval(
        RENEW_LUA,
        1,
        lockKey(runId),
        lease.token,
        String(RECHECK_LOCK_TTL_MS)
      )) as number;
      if (stopped) return;
      if (renewed === 1) holdUntil(sentAt + RECHECK_LOCK_TTL_MS);
      else lose();
    } catch (error) {
      log.warn("recheck_lock_redis_unavailable", {
        runId,
        op: "renew",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const renew = (): Promise<void> => {
    inFlight ??= sendRenewal().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const renewTimer = setInterval(() => void renew(), RENEW_INTERVAL_MS);
  holdUntil(lease.expiresAt);

  return {
    signal,
    assertHeld: async () => {
      signal.throwIfAborted();
      await raceAbort(renew(), signal);
      signal.throwIfAborted();
    },
    stop,
  };
}

/**
 * Release the lock. Owner-checked: only deletes the key if it still carries our
 * token, so a late release from an overrun request can't wipe a newer one. It waits
 * for Redis only for `REDIS_TIMEOUT_MS`: the TTL frees a key that is not released.
 */
export async function releaseRecheckLock(
  runId: string,
  token: string
): Promise<void> {
  try {
    const redis = getRedisConnection();
    await withTimeout(
      redis.eval(RELEASE_LUA, 1, lockKey(runId), token),
      REDIS_TIMEOUT_MS
    );
  } catch (error) {
    log.warn("recheck_lock_redis_unavailable", {
      runId,
      op: "release",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
