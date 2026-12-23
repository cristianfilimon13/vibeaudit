import type { NextResponse } from "next/server";
import { redisRateLimit } from "@/lib/rate-limit";
import { tooManyRequests } from "@/lib/api/helpers";

/**
 * Per-user (authenticated) rate limit. Call after `getAuthSession()` in a route
 * handler. Returns a ready `429` response (with `Retry-After` in seconds) when
 * the user is over the limit, or `null` when the request may proceed.
 *
 * Key convention: `rl:user:{userId}:{scope}`. Fail-open via `redisRateLimit`
 * (Redis down → `null`, request allowed + warning logged).
 */
export async function enforceUserRateLimit(
  userId: string,
  scope: string,
  options: { windowMs: number; maxRequests: number }
): Promise<NextResponse | null> {
  const { limited, retryAfterMs } = await redisRateLimit(
    `rl:user:${userId}:${scope}`,
    options
  );

  if (limited) {
    return tooManyRequests(Math.ceil(retryAfterMs / 1000));
  }

  return null;
}
