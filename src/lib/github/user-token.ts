import type { Octokit } from "@octokit/rest";

import type { Prisma } from "@/generated/prisma";
import {
  decryptOAuthToken,
  encryptOAuthToken,
} from "@/lib/crypto/oauth-token-encryption";
import { validateEnv } from "@/lib/env";
import { createUserOctokit } from "@/lib/github/client";
import {
  classifyGithubFailure,
  createGithubFetch,
  GithubUnavailableError,
} from "@/lib/github/fetch-deadline";
import { withGithubAccountTokenLock } from "@/lib/github/user-token-store";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

// The one place that gives the user-to-server token of a user's GitHub Account.
// With "Expire user authorization tokens" on, the access token lives 8 h and the
// refresh token 6 months; GitHub rotates the refresh token at every use. A token
// close to its expiry is refreshed once, under the per-Account lock of
// user-token-store.ts, and the new pair is written in the same transaction.

export type GithubUserTokenFailure = "github_not_linked" | "github_reauth_required";

export type GithubAccountState = "linked" | "not_linked" | "reauth_required";

export type GithubUserCallResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: GithubUserTokenFailure };

type GithubUserTokenResult =
  | { ok: true; token: string; accountId: string }
  | { ok: false; reason: GithubUserTokenFailure };

const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";

// A token that expires within this margin is refreshed before use, so a call
// that starts on it does not get a 401 halfway.
const REFRESH_MARGIN_SECONDS = 5 * 60;

type TokenOwner = { userId: string; accountId: string };

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** `expires_at` null means a token without expiry (an App with expiry off). */
function isFresh(expiresAt: number | null, now: number): boolean {
  return expiresAt === null || expiresAt > now + REFRESH_MARGIN_SECONDS;
}

/** The same boundary as `getGithubAccountState`: expired at `expires_at`. */
function hasExpired(expiresAt: number | null, now: number): boolean {
  return expiresAt !== null && expiresAt <= now;
}

/**
 * The plaintext of a stored token, or null when it is missing or cannot be
 * decrypted (for example after an AUTH_SECRET rotation). Never logs the value.
 */
function readStoredToken(
  stored: string | null,
  field: "access_token" | "refresh_token",
  owner: TokenOwner
): string | null {
  if (!stored) {
    log.warn("github_user_token_unreadable", { ...owner, field, reason: "missing" });
    return null;
  }
  try {
    return decryptOAuthToken(stored);
  } catch (error) {
    log.warn("github_user_token_unreadable", {
      ...owner,
      field,
      reason: "undecryptable",
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function positiveSeconds(value: unknown): number | null {
  const seconds = typeof value === "string" ? Number(value) : value;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.floor(seconds);
}

type RefreshOutcome =
  | {
      kind: "refreshed";
      accessToken: string;
      refreshToken: string | null;
      expiresInSeconds: number | null;
    }
  | { kind: "bad_refresh_token" };

/**
 * One POST to GitHub's OAuth token endpoint. No retry: GitHub rotates the
 * refresh token at every use, so a second try with the old one fails for sure.
 * A transport failure, a non-2xx status or an OAuth error other than
 * `bad_refresh_token` throws `GithubUnavailableError`.
 */
async function requestTokenRefresh(
  refreshToken: string,
  signal: AbortSignal | undefined
): Promise<RefreshOutcome> {
  const env = validateEnv();
  const clientId = env.GITHUB_APP_CLIENT_ID;
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("GitHub App is not configured");
  }

  const response = await createGithubFetch({ signal })(GITHUB_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }).toString(),
  });
  if (!response.ok) {
    throw new GithubUnavailableError(
      `GitHub answered the token refresh with HTTP ${response.status}`
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new GithubUnavailableError("GitHub sent an unreadable token refresh response", {
      cause: error,
    });
  }
  const body =
    typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>)
      : {};

  if (typeof body.access_token === "string" && body.access_token.length > 0) {
    return {
      kind: "refreshed",
      accessToken: body.access_token,
      refreshToken:
        typeof body.refresh_token === "string" && body.refresh_token.length > 0
          ? body.refresh_token
          : null,
      expiresInSeconds: positiveSeconds(body.expires_in),
    };
  }
  // GitHub answers OAuth errors with a 200 and an `error` field.
  if (body.error === "bad_refresh_token") return { kind: "bad_refresh_token" };
  throw new GithubUnavailableError(
    `GitHub refused the token refresh: ${
      typeof body.error === "string" ? body.error : "no access token in the response"
    }`
  );
}

/**
 * Runs while this process holds the GitHub token lock of the Account. It reads
 * the row again: another holder may have refreshed the pair, rewritten it at a
 * sign-in, or deleted the row while this one waited.
 */
async function refreshUnderLock(
  tx: Prisma.TransactionClient,
  input: {
    owner: TokenOwner;
    rejectedToken: string | undefined;
    signal: AbortSignal | undefined;
  }
): Promise<GithubUserTokenResult> {
  const { owner } = input;
  const current = await tx.account.findUnique({
    where: { id: owner.accountId },
    select: { access_token: true, refresh_token: true, expires_at: true },
  });
  if (!current) return { ok: false, reason: "github_not_linked" };

  const storedToken = (): GithubUserTokenResult => {
    const token = readStoredToken(current.access_token, "access_token", owner);
    if (token === null) return { ok: false, reason: "github_reauth_required" };
    return { ok: true, token, accountId: owner.accountId };
  };

  if (input.rejectedToken !== undefined) {
    // Only the token GitHub refused is replaced. Any other stored token is newer:
    // another process refreshed it or a sign-in rewrote it after the refused call
    // read the row. A second refresh would rotate the refresh token again and
    // void the token that process just got.
    const stored = storedToken();
    if (!stored.ok || stored.token !== input.rejectedToken) return stored;
  } else if (isFresh(current.expires_at, nowSeconds())) {
    return storedToken();
  }

  if (!current.refresh_token) {
    // No refresh is possible. A token GitHub has not refused still works until
    // it expires.
    if (input.rejectedToken === undefined && !hasExpired(current.expires_at, nowSeconds())) {
      return storedToken();
    }
    log.warn("github_user_token_reauth_required", { ...owner, reason: "no_refresh_token" });
    return { ok: false, reason: "github_reauth_required" };
  }
  const refreshToken = readStoredToken(current.refresh_token, "refresh_token", owner);
  if (refreshToken === null) return { ok: false, reason: "github_reauth_required" };

  const outcome = await requestTokenRefresh(refreshToken, input.signal);

  if (outcome.kind === "bad_refresh_token") {
    // Expired (6 months) or revoked. Only a new GitHub sign-in brings a new pair.
    await tx.account.update({
      where: { id: owner.accountId },
      data: { refresh_token: null },
    });
    log.warn("github_user_token_reauth_required", { ...owner, reason: "bad_refresh_token" });
    return { ok: false, reason: "github_reauth_required" };
  }

  await tx.account.update({
    where: { id: owner.accountId },
    data: {
      access_token: encryptOAuthToken(outcome.accessToken),
      refresh_token: outcome.refreshToken ? encryptOAuthToken(outcome.refreshToken) : null,
      expires_at:
        outcome.expiresInSeconds === null ? null : nowSeconds() + outcome.expiresInSeconds,
    },
  });
  log.info("github_user_token_refreshed", { ...owner, forced: input.rejectedToken !== undefined });
  return { ok: true, token: outcome.accessToken, accountId: owner.accountId };
}

/**
 * A valid user-to-server token for the user's GitHub Account. The stored token
 * while it expires more than 5 minutes from now (or never); otherwise a refresh
 * under the Account's token lock. A token without a refresh token is returned
 * until it expires. `rejectedToken` is a token that GitHub just refused: it is
 * refreshed, unless the row already holds another token, which is used as is.
 *
 * Throws `GithubUnavailableError` when the refresh gets no usable answer from
 * GitHub, or when the lock does not come; the stored tokens stay as they are.
 */
export async function getGithubUserToken(
  userId: string,
  opts?: { rejectedToken?: string; signal?: AbortSignal }
): Promise<
  | { ok: true; token: string; accountId: string }
  | { ok: false; reason: GithubUserTokenFailure }
> {
  const account = await prisma.account.findUnique({
    where: { userId_provider: { userId, provider: "github" } },
    select: { id: true, access_token: true, expires_at: true },
  });
  if (!account) return { ok: false, reason: "github_not_linked" };

  const owner: TokenOwner = { userId, accountId: account.id };
  const token = readStoredToken(account.access_token, "access_token", owner);
  if (token === null) return { ok: false, reason: "github_reauth_required" };

  const rejectedToken = opts?.rejectedToken;
  if (rejectedToken === undefined && isFresh(account.expires_at, nowSeconds())) {
    return { ok: true, token, accountId: account.id };
  }

  return withGithubAccountTokenLock(account.id, (tx) =>
    refreshUnderLock(tx, { owner, rejectedToken, signal: opts?.signal })
  );
}

type TokenAttempt<T> = { unauthorized: false; value: T } | { unauthorized: true };

/** Runs `fn` on the token. A 401 is a result; every other error passes through. */
async function attemptWithToken<T>(
  token: string,
  fn: (octokit: Octokit) => Promise<T>
): Promise<TokenAttempt<T>> {
  try {
    return { unauthorized: false, value: await fn(createUserOctokit(token)) };
  } catch (error) {
    if (classifyGithubFailure(error) === "unauthorized") return { unauthorized: true };
    throw error;
  }
}

/**
 * Runs `fn` with an Octokit on the user's GitHub token. A 401 (a token revoked
 * on GitHub, or one that expired early) gets one forced refresh and one retry;
 * a second 401 means the user must sign in with GitHub again.
 *
 * Any other error of `fn` passes through unchanged, for the caller to classify.
 * A `GithubUnavailableError` from a refresh passes through as well.
 */
export async function withGithubUserOctokit<T>(
  userId: string,
  fn: (octokit: Octokit) => Promise<T>
): Promise<GithubUserCallResult<T>> {
  const stored = await getGithubUserToken(userId);
  if (!stored.ok) return { ok: false, reason: stored.reason };

  const first = await attemptWithToken(stored.token, fn);
  if (!first.unauthorized) return { ok: true, value: first.value };
  log.warn("github_user_token_rejected", {
    userId,
    accountId: stored.accountId,
    attempt: "stored",
  });

  const refreshed = await getGithubUserToken(userId, { rejectedToken: stored.token });
  if (!refreshed.ok) return { ok: false, reason: refreshed.reason };

  const second = await attemptWithToken(refreshed.token, fn);
  if (!second.unauthorized) return { ok: true, value: second.value };
  log.warn("github_user_token_rejected", {
    userId,
    accountId: refreshed.accountId,
    attempt: "refreshed",
  });
  return { ok: false, reason: "github_reauth_required" };
}

/**
 * The state of the user's GitHub link, from the database only: no GitHub call,
 * no decryption. `reauth_required` when there is no access token, or when it
 * has expired and there is no refresh token to renew it.
 */
export async function getGithubAccountState(userId: string): Promise<GithubAccountState> {
  const account = await prisma.account.findUnique({
    where: { userId_provider: { userId, provider: "github" } },
    select: { access_token: true, refresh_token: true, expires_at: true },
  });
  if (!account) return "not_linked";
  if (!account.access_token) return "reauth_required";
  if (
    account.expires_at !== null &&
    account.expires_at <= nowSeconds() &&
    !account.refresh_token
  ) {
    return "reauth_required";
  }
  return "linked";
}
