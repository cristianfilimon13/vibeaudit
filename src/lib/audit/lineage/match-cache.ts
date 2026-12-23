import { createHash } from "node:crypto";

import { log } from "@/lib/logger";
import { getRedisConnection } from "@/lib/queue/client";
import { MATCH_PROMPT_VERSION } from "./match-prompt";

// Match decisions are keyed by the fresh finding's lineage key + the run we
// compared against, so they are stable across re-queues of the same reconcile.
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;

export interface MatchCacheValue {
  /** Previous finding id this fresh finding matched, or null for "no match". */
  matchedPreviousId: string | null;
}

export function getMatchCacheKey(input: { freshKey: string; previousRunId: string }): string {
  const hash = createHash("sha256")
    .update(`${input.freshKey}:${input.previousRunId}:${MATCH_PROMPT_VERSION}`)
    .digest("hex");
  return `audit:reconcile:match:${hash}`;
}

export async function readMatchCache(key: string): Promise<MatchCacheValue | null> {
  // Soft-fail: a Redis outage or corrupt payload must not kill reconcile.
  try {
    const raw = await getRedisConnection().get(key);
    if (!raw) return null;
    return JSON.parse(raw) as MatchCacheValue;
  } catch (error) {
    log.warn("[ReconcileMatch] cache read failed", {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function writeMatchCache(key: string, value: MatchCacheValue): Promise<void> {
  try {
    await getRedisConnection().set(key, JSON.stringify(value), "EX", CACHE_TTL_SECONDS);
  } catch (error) {
    log.warn("[ReconcileMatch] cache write failed", {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
