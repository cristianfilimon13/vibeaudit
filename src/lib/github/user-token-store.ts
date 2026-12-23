import type { Prisma } from "@/generated/prisma";
import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

// The GitHub tokens of one user Account change under one lock at a time: a
// refresh, a sign-in that brings fresh tokens, the cleanup after a refused
// refresh. GitHub rotates the refresh token at every use, so two writers in
// parallel lose it. Postgres holds the lock, not Redis: there is no path that
// goes on without it.
//
// Two-int4 key (namespace, hashtext(Account.id)), like the audit-run lock
// (src/lib/queue/run-lock.ts). The single-bigint bootstrap lock (50_001,
// src/lib/auth/bootstrap-user.ts) lives in another key space.
export const GITHUB_TOKEN_LOCK_NAMESPACE = 50_002;

// The lock wait ends after 15 s (`lock_timeout` below). The transaction gets
// 5 s to start and 35 s to finish: the lock wait plus one 15 s GitHub call,
// with time left to write and commit.
const TRANSACTION_MAX_WAIT_MS = 5_000;
const TRANSACTION_TIMEOUT_MS = 35_000;

// Postgres: lock_not_available, raised when lock_timeout ends the wait.
const LOCK_NOT_AVAILABLE = "55P03";
// Prisma: the transaction API refused. Before the callback runs, the only cause
// is a start that did not come within maxWait.
const TRANSACTION_API_ERROR = "P2028";

/** The Postgres SQLSTATE behind a failed Prisma query, from any runtime copy. */
function sqlState(error: unknown): string | undefined {
  const meta = (error as { meta?: { driverAdapterError?: { cause?: unknown } } } | null)?.meta;
  const cause = meta?.driverAdapterError?.cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  const { originalCode, code } = cause as { originalCode?: unknown; code?: unknown };
  if (typeof originalCode === "string") return originalCode;
  return typeof code === "string" ? code : undefined;
}

function prismaCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Runs `fn` in a transaction that holds the GitHub token lock of the Account.
 * `fn` must read the Account row again through `tx`: another holder may have
 * changed or deleted it before the lock came.
 *
 * A lock that does not come within 15 s, or a transaction that cannot start
 * within 5 s, fails as `GithubUnavailableError` before `fn` runs, so nothing is
 * written. What `fn` throws passes through, and its writes roll back.
 */
export async function withGithubAccountTokenLock<T>(
  accountId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  let started = false;
  try {
    return await prisma.$transaction(
      async (tx) => {
        started = true;
        try {
          await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`;
          // Released at COMMIT/ROLLBACK. Under READ COMMITTED, every statement
          // of `fn` sees what the previous holder committed.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GITHUB_TOKEN_LOCK_NAMESPACE}::int, hashtext(${accountId}))`;
        } catch (error) {
          if (sqlState(error) === LOCK_NOT_AVAILABLE) {
            throw new GithubUnavailableError(
              "The GitHub token lock did not come within 15 s",
              { cause: error }
            );
          }
          throw error;
        }
        return fn(tx);
      },
      { maxWait: TRANSACTION_MAX_WAIT_MS, timeout: TRANSACTION_TIMEOUT_MS }
    );
  } catch (error) {
    if (!started && prismaCode(error) === TRANSACTION_API_ERROR) {
      throw new GithubUnavailableError(
        `The GitHub token transaction did not start within ${TRANSACTION_MAX_WAIT_MS} ms`,
        { cause: error }
      );
    }
    throw error;
  }
}

export type GithubSignInTokens = {
  userId: string;
  providerAccountId: string;
  access_token?: string | null;
  refresh_token?: string | null;
  // Epoch seconds, as Auth.js computes it from `expires_in`.
  expires_at?: number | null;
};

/**
 * Stores the tokens of a GitHub sign-in on the Account it already has. Auth.js
 * never updates an existing Account, so without this the stored pair would
 * stay the one from the first link.
 *
 * Writes only on the row of this identity and this user. It never creates a
 * row: a row deleted before or while the write waits for the lock stays
 * deleted.
 */
export async function persistGithubSignInTokens(input: GithubSignInTokens): Promise<void> {
  const account = await prisma.account.findUnique({
    where: {
      provider_providerAccountId: {
        provider: "github",
        providerAccountId: input.providerAccountId,
      },
    },
    select: { id: true, userId: true },
  });
  if (!account) return;
  if (account.userId !== input.userId) {
    log.warn("github_sign_in_tokens_skipped", {
      reason: "linked_to_another_user",
      userId: input.userId,
    });
    return;
  }

  await withGithubAccountTokenLock(account.id, async (tx) => {
    const current = await tx.account.findUnique({
      where: { id: account.id },
      select: { userId: true },
    });
    if (!current || current.userId !== input.userId) return;

    await tx.account.update({
      where: { id: account.id },
      data: {
        access_token: input.access_token ? encryptOAuthToken(input.access_token) : null,
        refresh_token: input.refresh_token ? encryptOAuthToken(input.refresh_token) : null,
        expires_at: input.expires_at ?? null,
      },
    });
  });
}
