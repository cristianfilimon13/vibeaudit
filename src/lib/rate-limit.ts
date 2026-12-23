import type IORedis from "ioredis";

import { createRedisConnection, quitWithinDeadline } from "@/lib/queue/client";
import { log } from "@/lib/logger";

// Fixed-window rate limiter backed by Redis so limits hold across multiple
// Next.js instances (an in-memory Map would only limit the process that
// happened to receive the request — N instances => N× the configured limit).
//
// Atomicity matters: a naive INCR followed by a separate EXPIRE can leave a key
// without a TTL if the process dies between the two commands, making the key
// live forever and the limit permanent. The Lua script runs INCR + PEXPIRE as a
// single atomic step (PEXPIRE only on the first hit) to avoid that race.
const FIXED_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return {current, ttl}
`;

// The limiter has its own connection, and opening it does not open the shared
// one: a CLI that only clears a count would otherwise also hold a connection
// with no error listener. The shared one (`maxRetriesPerRequest:
// null`, which the BullMQ workers need) keeps every command while Redis is away
// and sends it when Redis comes back. For a limiter that is wrong: a command
// whose caller already failed open would still run, so the failed sign-ins of an
// old outage could lock the owner out for a new window, and a late DEL could
// erase a newer counter. So a limiter command is sent only on a ready connection
// and only before its deadline:
// - no offline queue: a command is never kept for a later connection;
// - `maxRetriesPerRequest: 0` and no resend: a command Redis did not answer
//   before the connection dropped is rejected, not sent again;
// - `socketTimeout`: a connection that stops answering is closed, which rejects
//   the commands still waiting in it, so they do not pile up.

// The wait for a ready connection and the answer share one deadline. Without
// it, fail-open would wait for Redis to come back, and every request behind the
// limiter with it. A local Redis answers in a few ms.
const REDIS_COMMAND_DEADLINE_MS = 500;
// The connection handshake also runs under the socket timeout, so it stays well
// above the deadline: a slow Redis still becomes ready.
const REDIS_SOCKET_TIMEOUT_MS = 4 * REDIS_COMMAND_DEADLINE_MS;

let limiterConnection: IORedis | null = null;

function getLimiterConnection(): IORedis {
  if (!limiterConnection) {
    limiterConnection = createRedisConnection({
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
      socketTimeout: REDIS_SOCKET_TIMEOUT_MS,
    });
    // Each caller that waits for a ready connection adds one "ready" listener and
    // removes it at its deadline. While Redis reconnects, the count follows the
    // traffic of the last 500 ms, not a leak.
    limiterConnection.setMaxListeners(0);
    limiterConnection.on("error", (error: Error) => {
      log.warn("rate_limit_redis_connection_error", { error: error.message });
    });
  }
  return limiterConnection;
}

/**
 * Waits for a ready connection, then sends the command, all within the deadline.
 * At the deadline the caller stops waiting and its listener goes away, so the
 * command is never sent later and a long outage keeps no state per request.
 */
function sendWithinDeadline<T>(send: (connection: IORedis) => Promise<T>): Promise<T> {
  const connection = getLimiterConnection();
  return new Promise<T>((resolve, reject) => {
    const start = async () => {
      try {
        resolve(await send(connection));
      } catch (error) {
        reject(error);
      } finally {
        clearTimeout(timer);
      }
    };
    const timer = setTimeout(() => {
      connection.off("ready", start);
      reject(new Error(`Redis did not answer within ${REDIS_COMMAND_DEADLINE_MS} ms`));
    }, REDIS_COMMAND_DEADLINE_MS);
    if (connection.status === "ready") {
      void start();
    } else {
      connection.once("ready", start);
    }
  });
}

/**
 * Increment the counter for `key` within a fixed window and report whether the
 * caller is over the limit. Callers pass the full key, namespaced by convention
 * (`rl:ip:…` for IP limits, `rl:user:…` for per-user limits, `rl:login:…` for
 * sign-in attempts per email).
 *
 * Fail-open: any Redis error, or no ready connection and answer within the
 * deadline, returns `{ limited: false }` and logs a warning. Rate limiting is
 * best-effort anti-abuse; if Redis is down the app is already degraded and we
 * never block legitimate traffic on it.
 */
export async function redisRateLimit(
  key: string,
  options: { windowMs: number; maxRequests: number }
): Promise<{ limited: boolean; retryAfterMs: number }> {
  try {
    const result = (await sendWithinDeadline((redis) =>
      redis.eval(FIXED_WINDOW_LUA, 1, key, String(options.windowMs))
    )) as [number, number];

    const count = Number(result[0]);
    const ttl = Number(result[1]);

    if (count > options.maxRequests) {
      return { limited: true, retryAfterMs: Math.max(0, ttl) };
    }

    return { limited: false, retryAfterMs: 0 };
  } catch (error) {
    log.warn("rate_limit_redis_unavailable", {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return { limited: false, retryAfterMs: 0 };
  }
}

/**
 * Forgets the counter for `key`. Fail-open, with the same deadline, like the
 * limiter: it never throws. Returns false when Redis did not take the command,
 * so a caller that must tell a person (the CLI reset) can say so.
 */
export async function clearRateLimit(key: string): Promise<boolean> {
  try {
    await sendWithinDeadline((redis) => redis.del(key));
    return true;
  } catch (error) {
    log.warn("rate_limit_redis_unavailable", {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Closes the limiter connection, for a process that is about to exit, such as
 * a CLI: an open connection keeps it running. Bounded by `timeoutMs`
 * (`quitWithinDeadline`), so a Redis that is down cannot hold the exit. Does
 * nothing when no limiter command ran. Never throws.
 */
export async function closeRateLimitConnection(timeoutMs: number): Promise<void> {
  const closing = limiterConnection;
  if (!closing) return;
  limiterConnection = null;
  await quitWithinDeadline(closing, timeoutMs);
}
