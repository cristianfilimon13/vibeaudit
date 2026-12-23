import { randomUUID } from "node:crypto";
import { log } from "@/lib/logger";
import { getRedisConnection } from "@/lib/queue/client";

const LOCK_TTL_MS = 300_000;

const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

function lockKey(newerResultId: string, olderResultId: string): string {
  return `domain-match:${newerResultId}:${olderResultId}`;
}

function warnRedisUnavailable(op: "acquire" | "check", newerResultId: string, olderResultId: string, error: unknown) {
  log.warn("domain_match_lock_redis_unavailable", {
    op,
    newerResultId,
    olderResultId,
    error: error instanceof Error ? error.message : String(error),
  });
}

/**
 * Fail-open, like the re-check and audit-one locks: with Redis down the match
 * runs without the lock (the service's optimistic write still stops a second
 * publish), and the comparison reads as not in progress instead of a 500.
 */
export async function acquireDomainMatchLock(
  newerResultId: string,
  olderResultId: string,
): Promise<string | null> {
  const token = randomUUID();
  try {
    const redis = getRedisConnection();
    const result = await redis.set(lockKey(newerResultId, olderResultId), token, "PX", LOCK_TTL_MS, "NX");
    return result === "OK" ? token : null;
  } catch (error) {
    warnRedisUnavailable("acquire", newerResultId, olderResultId, error);
    return token;
  }
}

export async function releaseDomainMatchLock(
  newerResultId: string,
  olderResultId: string,
  token: string,
): Promise<void> {
  try {
    const redis = getRedisConnection();
    // A late release can only delete the key if it still belongs to this request.
    await redis.eval(RELEASE_LUA, 1, lockKey(newerResultId, olderResultId), token);
  } catch (error) {
    // The TTL will clear the lock even if Redis is temporarily unavailable.
    log.error("Could not release domain match lock", {
      newerResultId,
      olderResultId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function isDomainMatchLockHeld(
  newerResultId: string,
  olderResultId: string,
): Promise<boolean> {
  try {
    const redis = getRedisConnection();
    return (await redis.exists(lockKey(newerResultId, olderResultId))) > 0;
  } catch (error) {
    warnRedisUnavailable("check", newerResultId, olderResultId, error);
    return false;
  }
}
