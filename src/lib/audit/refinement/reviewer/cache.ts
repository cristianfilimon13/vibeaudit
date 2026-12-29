import { createHash } from "node:crypto";

import { getQualityModel } from "@/lib/audit/models";
import { log } from "@/lib/logger";
import { getRedisConnection } from "@/lib/queue/client";
import { PROMPT_VERSION } from "./prompt";

const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;

export interface ReviewerCacheValue {
  verdict: string;
  reason: string;
  citation: string | null;
  reviewedSeverity: string | null;
  modelVersion: string;
}

/**
 * The project is part of the key. A fingerprint does not name its project, so
 * without it a verdict for one repository could serve another.
 */
export function getReviewerCacheKey(input: {
  projectId: string;
  findingFingerprint: string;
  snippetHash: string;
  model?: string;
}) {
  const hash = createHash("sha256")
    .update(
      `${input.projectId}:${input.findingFingerprint}:${input.snippetHash}:${PROMPT_VERSION}:${input.model ?? getQualityModel()}`
    )
    .digest("hex");
  return `audit:refinement:reviewer:${hash}`;
}

/** Single-flight lock TTL: short relative to the 30-day cache, long enough to cover a reviewer batch. */
const LOCK_TTL_SECONDS = 60;
const lockKey = (cacheKey: string) => `${cacheKey}:lock`;

/**
 * Batch-read all reviewer cache keys in a single Redis `MGET`
 * instead of N serial `GET`s in the candidate loop. Returns a key→value map;
 * misses (absent, corrupt, or stale-model entries) map to `null`. Soft-fail: a
 * Redis outage yields an all-`null` map (everything re-reviewed), never a throw —
 * same fail-open posture as `readReviewerCache`.
 */
export async function readReviewerCacheBatch(
  keys: string[],
  model = getQualityModel()
): Promise<Map<string, ReviewerCacheValue | null>> {
  const result = new Map<string, ReviewerCacheValue | null>();
  if (keys.length === 0) return result;
  try {
    const raws = await getRedisConnection().mget(...keys);
    keys.forEach((key, i) => {
      const raw = raws[i];
      if (!raw) {
        result.set(key, null);
        log.debug("[RefinementReviewer] cache miss", { key });
        return;
      }
      try {
        const parsed = JSON.parse(raw) as ReviewerCacheValue;
        // A stale-model entry is a miss — it must be re-reviewed on the new model.
        const fresh = parsed.modelVersion === model ? parsed : null;
        result.set(key, fresh);
        log.debug(
          fresh
            ? "[RefinementReviewer] cache hit"
            : "[RefinementReviewer] cache miss",
          { key }
        );
      } catch {
        result.set(key, null);
        log.debug("[RefinementReviewer] cache miss", { key });
      }
    });
  } catch (error) {
    log.warn("[RefinementReviewer] batch cache read failed", {
      keyCount: keys.length,
      error: error instanceof Error ? error.message : String(error),
    });
    for (const key of keys) result.set(key, null);
  }
  return result;
}

/**
 * Single-flight admission for the reviewer LLM. Acquire a short
 * `SET NX` lock per cache key in ONE pipeline; returns the subset of keys this
 * caller won (lock acquired). Keys lost to a concurrent refinement run reviewing
 * the same fingerprint are excluded so only one run pays for the LLM call — the
 * loser re-reads the cache once the winner writes it. Soft-fail: a Redis outage
 * returns the full key set (everyone proceeds, same as no lock) rather than
 * blocking the run.
 */
export async function acquireReviewerLocks(keys: string[]): Promise<Set<string>> {
  const won = new Set<string>();
  if (keys.length === 0) return won;
  try {
    const pipeline = getRedisConnection().pipeline();
    for (const key of keys) {
      pipeline.set(lockKey(key), "1", "EX", LOCK_TTL_SECONDS, "NX");
    }
    const results = await pipeline.exec();
    keys.forEach((key, i) => {
      // ioredis exec() → [err, reply][]; reply "OK" means the NX set succeeded.
      if (results?.[i]?.[1] === "OK") won.add(key);
    });
  } catch (error) {
    log.warn("[RefinementReviewer] lock acquisition failed; proceeding without single-flight", {
      keyCount: keys.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Set(keys);
  }
  return won;
}

/** Release reviewer single-flight locks (best-effort; the TTL is the safety net). */
export async function releaseReviewerLocks(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  try {
    const pipeline = getRedisConnection().pipeline();
    for (const key of keys) pipeline.del(lockKey(key));
    await pipeline.exec();
  } catch (error) {
    log.warn("[RefinementReviewer] lock release failed (TTL will reclaim)", {
      keyCount: keys.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function readReviewerCache(key: string): Promise<ReviewerCacheValue | null> {
  // Soft-fail: Redis outage or corrupt payload must not kill the refinement run.
  try {
    const raw = await getRedisConnection().get(key);
    if (!raw) {
      log.debug("[RefinementReviewer] cache miss", { key });
      return null;
    }

    const parsed = JSON.parse(raw) as ReviewerCacheValue;
    const fresh = parsed.modelVersion === getQualityModel() ? parsed : null;
    log.debug(
      fresh
        ? "[RefinementReviewer] cache hit"
        : "[RefinementReviewer] cache miss",
      { key }
    );
    return fresh;
  } catch (error) {
    log.warn("[RefinementReviewer] cache read failed", {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function writeReviewerCache(key: string, value: ReviewerCacheValue) {
  try {
    await getRedisConnection().set(key, JSON.stringify(value), "EX", CACHE_TTL_SECONDS);
  } catch (error) {
    log.warn("[RefinementReviewer] cache write failed", {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
