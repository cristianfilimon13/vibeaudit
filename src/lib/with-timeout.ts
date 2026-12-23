/**
 * How long a request waits for Redis. The shared client retries a command forever
 * while it reconnects (`maxRetriesPerRequest: null`), so a command can hang instead
 * of failing.
 */
export const REDIS_TIMEOUT_MS = 5_000;

/** Rejects when `promise` does not settle within `ms`; clears its timer either way. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
