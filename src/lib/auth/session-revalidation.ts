import type { JWT } from "next-auth/jwt";
import { UserRole } from "@/generated/prisma";
import { SESSION_REVALIDATE_MS } from "@/lib/auth/session-constants";
import { log } from "@/lib/logger";

/** The columns of the user row that a session is checked against. */
export type SessionUserRow = {
  role: UserRole;
  isSuperAdmin: boolean;
  sessionVersion: number;
};

/**
 * Due when the token has no usable check time, when the check time is in the
 * future (the clock moved back), or when it is older than the window.
 */
export function isClaimsCheckDue(checkedAt: unknown, now: number): boolean {
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) return true;
  if (checkedAt > now) return true;
  return now - checkedAt > SESSION_REVALIDATE_MS;
}

/**
 * Binds a session token to its user row, on every read of the session after
 * sign-in. `null` closes the session.
 *
 * - A token without `sessionVersion` (issued before versions existed) closes.
 * - Inside the window the token is returned as it is, with no read.
 * - Past it the row is read: no row, or another version, closes the session;
 *   otherwise `role` and `isSuperAdmin` come from the row and the check time
 *   moves to `now`. The token's version is never changed here: only sign-in
 *   writes it.
 * - A failed read keeps the session without its rights, for this read only.
 *   The check time stays, so the next read tries again.
 */
export async function revalidateSessionToken(
  token: JWT,
  now: number,
  readUser: (id: string) => Promise<SessionUserRow | null>
): Promise<JWT | null> {
  if (typeof token.sessionVersion !== "number") {
    log.auth("session_closed", { userId: token.id, reason: "no_session_version" });
    return null;
  }
  if (!isClaimsCheckDue(token.claimsCheckedAt, now)) return token;

  let row: SessionUserRow | null;
  try {
    row = await readUser(token.id);
  } catch (error) {
    log.warn("session_revalidation_failed", {
      userId: token.id,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { ...token, role: UserRole.USER, isSuperAdmin: false };
  }

  if (!row) {
    log.auth("session_closed", { userId: token.id, reason: "user_row_missing" });
    return null;
  }
  if (row.sessionVersion !== token.sessionVersion) {
    log.auth("session_closed", { userId: token.id, reason: "version_changed" });
    return null;
  }

  return {
    ...token,
    role: row.role,
    isSuperAdmin: row.isSuperAdmin,
    claimsCheckedAt: now,
  };
}
