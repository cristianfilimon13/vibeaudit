import { createHash } from "crypto";
import { CredentialsSignin } from "next-auth";

import { clearRateLimit, redisRateLimit } from "@/lib/rate-limit";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

/**
 * Thrown by credentials `authorize` while an email is limited. Auth.js hands
 * `code` to the login form. The limit also covers unknown emails, so the answer
 * does not say whether an account exists.
 */
export class TooManyLoginAttempts extends CredentialsSignin {
  code = "too_many_attempts";
}

// A hash: the raw email never reaches Redis, and the key has a fixed size
// whatever the client sends.
function attemptsKey(email: string): string {
  return `rl:login:${createHash("sha256").update(email).digest("hex")}`;
}

/**
 * Counts a sign-in attempt for `email` (already normalized) and throws when the
 * email is over the limit. The limit does not use the client IP: without a
 * reverse proxy the client writes `X-Forwarded-For` itself and can change it on
 * every request. The attempt is counted before the password check, so parallel
 * guesses cannot pass the check together.
 */
export async function countLoginAttempt(email: string): Promise<void> {
  const { limited } = await redisRateLimit(attemptsKey(email), {
    windowMs: WINDOW_MS,
    maxRequests: MAX_ATTEMPTS,
  });
  if (limited) throw new TooManyLoginAttempts();
}

/**
 * A successful sign-in clears the count, so only failures add up. Fail-open:
 * returns false when Redis did not take the clear.
 */
export async function clearLoginAttempts(email: string): Promise<boolean> {
  return clearRateLimit(attemptsKey(email));
}
