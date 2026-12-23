import fs from "node:fs";

import IORedis, { type RedisOptions } from "ioredis";

import { log } from "@/lib/logger";

let connection: IORedis | null = null;

function resolveRedisUrl(): string {
  const nodeEnv = process.env.NODE_ENV ?? "development";
  const url = process.env.REDIS_URL;

  if (!url) {
    // Only development gets the implicit localhost default. In production/test a
    // missing REDIS_URL is a misconfiguration that must fail loudly rather than
    // silently connect to a non-existent local Redis (env.ts enforces this too;
    // this is defence-in-depth at the connection boundary).
    if (nodeEnv === "development") return "redis://localhost:6382";
    throw new Error(
      "REDIS_URL is required in production/test environments"
    );
  }

  // Both redis:// and rediss:// are valid in every environment. TLS is opt-in:
  // the self-hosted compose keeps Redis password-protected on an internal
  // network (env.ts requires REDIS_PASSWORD in production).
  return url;
}

// When the URL is a `rediss://` (TLS) scheme, ioredis needs an explicit `tls`
// block to trust our self-signed CA and to match the server cert CN. Without it
// the connection fails with a self-signed-cert / CN-mismatch error in prod.
//
// Defensive: we only attach `tls` when the scheme is `rediss://` AND a CA file
// is configured (REDIS_CA_FILE). `servername` (SNI + CN check) defaults to the
// URL host, overridable via REDIS_TLS_SERVERNAME when the cert CN differs from
// the connect host.
function resolveRedisTlsOptions(url: string): RedisOptions["tls"] | undefined {
  if (!url.startsWith("rediss://")) return undefined;

  const caFile = process.env.REDIS_CA_FILE;
  if (!caFile) return undefined;

  let servername = process.env.REDIS_TLS_SERVERNAME;
  if (!servername) {
    try {
      servername = new URL(url).hostname;
    } catch {
      servername = undefined;
    }
  }

  return {
    ca: fs.readFileSync(caFile),
    ...(servername ? { servername } : {}),
  };
}

/**
 * Opens a new connection to the instance Redis, with the URL and TLS of the
 * shared one and the caller's `options`. The caller owns it: it adds its own
 * `error` listener and closes it.
 */
export function createRedisConnection(options: RedisOptions = {}): IORedis {
  const url = resolveRedisUrl();
  const tls = resolveRedisTlsOptions(url);
  return new IORedis(url, {
    ...options,
    ...(tls ? { tls } : {}),
  });
}

export function getRedisConnection(): IORedis {
  if (!connection) {
    connection = createRedisConnection({ maxRetriesPerRequest: null });
  }
  return connection;
}

/**
 * Closes `redis` for a process that is about to exit, such as a CLI. `quit()`
 * lets Redis answer the commands already sent, but with Redis down it can wait
 * forever, and the reconnect timer keeps the process running. Past `timeoutMs`,
 * or on an error, `disconnect()` drops the socket and stops the reconnects.
 * Never throws.
 */
export async function quitWithinDeadline(redis: IORedis, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    if ((await Promise.race([redis.quit(), deadline])) === "timeout") {
      log.warn("redis_quit_timeout", { timeoutMs });
      redis.disconnect();
    }
  } catch (error) {
    log.warn("redis_quit_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    redis.disconnect();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Closes the shared connection. Without `timeoutMs`, waits for `quit()` and
 * throws its error. With it, the close is bounded (`quitWithinDeadline`).
 */
export async function closeRedisConnection(timeoutMs?: number): Promise<void> {
  if (!connection) return;
  if (timeoutMs === undefined) {
    await connection.quit();
    connection = null;
    return;
  }
  const closing = connection;
  connection = null;
  await quitWithinDeadline(closing, timeoutMs);
}
