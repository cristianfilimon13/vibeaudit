import { uniqueViolationFields } from "@/lib/prisma-errors";

/** Default bound on slug-collision retries (race on the `@@unique` constraint). */
const DEFAULT_MAX_ATTEMPTS = 25;

/**
 * True when `error` is a Prisma unique-constraint violation (P2002) on a `slug`
 * column. Reads the driver-adapter shape and `meta.target` alike, from any copy
 * of the Prisma runtime (see `uniqueViolationFields`).
 */
export function isSlugUniqueViolation(error: unknown): boolean {
  return uniqueViolationFields(error).includes("slug");
}

/**
 * Run `fn`, retrying on a `slug` unique-constraint race. The slug generators
 * recompute a fresh candidate each attempt (they re-query committed rows), so a
 * concurrent insert that took the slug between generate and write resolves on the
 * next pass. Non-slug errors propagate immediately. Throws the last `P2002` if the
 * bound is exhausted (pathological contention).
 */
export async function withSlugRetry<T>(
  fn: () => Promise<T>,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isSlugUniqueViolation(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}
