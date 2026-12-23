import {
  createAppAuth,
  type InstallationAccessTokenAuthentication,
  type InstallationAuthOptions,
} from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";

import {
  decryptInstallationToken,
  encryptInstallationToken,
} from "@/lib/crypto/installation-token-encryption";
import { getGithubAppPrivateKey, isGithubAppEnabled, validateEnv } from "@/lib/env";
import { GITHUB_USER_AGENT } from "@/lib/github/client";
import { SourceDisconnectedError } from "@/lib/github/errors";
import { createGithubFetch } from "@/lib/github/fetch-deadline";
import { log } from "@/lib/logger";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { getRedisConnection } from "@/lib/queue/client";

// Every GitHub request here (App JWT calls, the installation-token mint and the
// installation calls) runs on the deadline fetch from fetch-deadline.ts, so a hung
// GitHub call cannot stall a worker or API route while it waits indefinitely.
const INSTALLATION_TOKEN_TTL_SECONDS = 50 * 60;
// Single-flight around the installation-token mint. A short lock
// (well under the 50-min token validity, so no starvation) lets one worker mint
// while concurrent workers for the same scope poll the cache for its result.
const TOKEN_MINT_LOCK_TTL_SECONDS = 30;
const TOKEN_MINT_POLL_ATTEMPTS = 3;
const TOKEN_MINT_POLL_INTERVAL_MS = 500;
// GitHub refuses a token request for a repository that is not (or no longer) in
// the installation: 404 for an unknown installation, 422 for a repository it
// does not reach.
const REPOSITORY_REFUSAL_STATUSES = new Set([404, 422]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type InstallationId = bigint | number | string;
type RedisConnection = ReturnType<typeof getRedisConnection>;

/**
 * The smallest (repository, permission) pair a token request names. A call on one
 * repository (clone, fetch, ls-remote, its branch list) gets a token for that
 * repository with `contents: read`. A call on the whole installation gets
 * `metadata: read` and no repository filter. No call gets the default token,
 * which covers every repository with every permission of the App.
 */
export type InstallationTokenScope =
  | { kind: "repository"; repositoryId: bigint }
  | { kind: "installation" };

type TokenLogContext = {
  installationId: string;
  scope: InstallationTokenScope["kind"];
  repositoryId?: string;
};

function getGithubAppConfig() {
  if (!isGithubAppEnabled()) {
    throw new Error("GitHub App is not configured");
  }

  const env = validateEnv();
  return {
    appId: env.GITHUB_APP_ID!,
    privateKey: getGithubAppPrivateKey(),
    clientId: env.GITHUB_APP_CLIENT_ID!,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET!,
  };
}

function normalizeInstallationId(installationId: InstallationId): string {
  return String(installationId);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// One counter per installation. Invalidation increments it, so every cached
// token of the installation becomes unreachable at once, without a SCAN on the
// Redis that BullMQ shares. The old keys expire on their TTL.
function installationGenerationKey(installationId: string): string {
  return `gh:install:${installationId}:gen`;
}

function installationTokenCacheKey(
  installationId: string,
  generation: string,
  scope: InstallationTokenScope
): string {
  const base = `gh:install:${installationId}:g${generation}`;
  return scope.kind === "repository"
    ? `${base}:repo:${scope.repositoryId}:token`
    : `${base}:token`;
}

function tokenLogContext(installationId: string, scope: InstallationTokenScope): TokenLogContext {
  return scope.kind === "repository"
    ? { installationId, scope: scope.kind, repositoryId: String(scope.repositoryId) }
    : { installationId, scope: scope.kind };
}

function installationAuthScope(
  scope: InstallationTokenScope
): Pick<InstallationAuthOptions, "repositoryIds" | "permissions"> {
  return scope.kind === "repository"
    ? { repositoryIds: [Number(scope.repositoryId)], permissions: { contents: "read" } }
    : { permissions: { metadata: "read" } };
}

// Web admission and the clone worker can hold a project lock through these
// reads. A stalled cache must enter the same fallback as a Redis rejection.
/** The current generation; a missing counter is generation 0. */
async function readGeneration(redis: RedisConnection, installationId: string): Promise<string> {
  const generation = (await withTimeout(redis.get(installationGenerationKey(installationId)), REDIS_TIMEOUT_MS)) ?? "0";
  if (!/^\d+$/.test(generation)) {
    throw new Error("Installation token generation is not a counter");
  }
  return generation;
}

/** A cached value that does not decrypt (another AUTH_SECRET, an old plaintext entry) is a miss. */
async function readCachedToken(
  redis: RedisConnection,
  cacheKey: string,
  context: TokenLogContext
): Promise<string | null> {
  const stored = await withTimeout(redis.get(cacheKey), REDIS_TIMEOUT_MS);
  if (!stored) return null;
  try {
    return decryptInstallationToken(stored);
  } catch (error) {
    log.warn("[GithubApp] Cached installation token does not decrypt; minting a new one", {
      ...context,
      error: errorMessage(error),
    });
    return null;
  }
}

async function writeCachedToken(
  cacheKey: string,
  token: string,
  context: TokenLogContext
): Promise<void> {
  try {
    const redis = getRedisConnection();
    await withTimeout(redis.set(
      cacheKey,
      encryptInstallationToken(token),
      "EX",
      INSTALLATION_TOKEN_TTL_SECONDS
    ), REDIS_TIMEOUT_MS);
  } catch (error) {
    log.warn("[GithubApp] Failed to write installation token cache", {
      ...context,
      error: errorMessage(error),
    });
  }
}

function isRepositoryRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) return false;
  const { status } = error as { status?: unknown };
  return typeof status === "number" && REPOSITORY_REFUSAL_STATUSES.has(status);
}

async function mintInstallationToken(
  installationId: string,
  scope: InstallationTokenScope,
  context: TokenLogContext
): Promise<string> {
  // createAppAuth falls back to a request without a deadline; hand it one that
  // runs on the deadline fetch.
  const auth = createAppAuth({
    ...getGithubAppConfig(),
    request: new Octokit({
      userAgent: GITHUB_USER_AGENT,
      request: { fetch: createGithubFetch() },
    }).request,
  });

  let result: InstallationAccessTokenAuthentication;
  try {
    result = await auth({
      type: "installation",
      installationId,
      ...installationAuthScope(scope),
    });
  } catch (error) {
    if (scope.kind === "repository" && isRepositoryRefusal(error)) {
      log.warn("[GithubApp] GitHub refused a token for the repository — source disconnected", {
        ...context,
        status: (error as { status: number }).status,
      });
      throw new SourceDisconnectedError(installationId, "source_disconnected");
    }
    throw error;
  }

  if (result.type !== "token" || result.tokenType !== "installation") {
    throw new Error("GitHub App did not return an installation token");
  }
  return result.token;
}

export function getAppOctokit(): Octokit {
  return new Octokit({
    userAgent: GITHUB_USER_AGENT,
    authStrategy: createAppAuth,
    auth: getGithubAppConfig(),
    request: { fetch: createGithubFetch() },
  });
}

export async function getInstallationToken(
  installationId: InstallationId,
  scope: InstallationTokenScope
): Promise<string> {
  const normalizedInstallationId = normalizeInstallationId(installationId);
  const context = tokenLogContext(normalizedInstallationId, scope);

  // Stays null when Redis cannot say which generation is current. The token is
  // then minted without the cache: an older generation may hold a revoked token.
  let cacheKey: string | null = null;
  try {
    const redis = getRedisConnection();
    const generation = await readGeneration(redis, normalizedInstallationId);
    cacheKey = installationTokenCacheKey(normalizedInstallationId, generation, scope);
    const cached = await readCachedToken(redis, cacheKey, context);
    if (cached) {
      log.debug("[GithubApp] Using cached installation token", context);
      return cached;
    }
  } catch (error) {
    log.warn("[GithubApp] Redis token cache unavailable", {
      ...context,
      error: errorMessage(error),
    });
  }

  // Single-flight: only the lock winner mints; concurrent callers for the same
  // scope poll the cache for the winner's token instead of fanning out N parallel
  // mint calls to the GitHub App Auth API. Redis outage → mint without a lock
  // (fail-open, same posture as the cache read above).
  let heldLockKey: string | null = null;
  if (cacheKey !== null) {
    const lockKey = `${cacheKey}:lock`;
    try {
      const redis = getRedisConnection();
      const acquired = await withTimeout(redis.set(lockKey, "1", "EX", TOKEN_MINT_LOCK_TTL_SECONDS, "NX"), REDIS_TIMEOUT_MS);
      if (acquired === "OK") {
        heldLockKey = lockKey;
      } else {
        for (let attempt = 0; attempt < TOKEN_MINT_POLL_ATTEMPTS; attempt += 1) {
          await sleep(TOKEN_MINT_POLL_INTERVAL_MS);
          const cached = await readCachedToken(redis, cacheKey, context);
          if (cached) {
            log.debug("[GithubApp] Reused token minted by a concurrent caller", context);
            return cached;
          }
        }
        // Winner is slow or crashed: fall through and mint ourselves rather than block
        // the caller past the lock TTL.
      }
    } catch (error) {
      log.warn("[GithubApp] token single-flight unavailable; minting without lock", {
        ...context,
        error: errorMessage(error),
      });
    }
  }

  try {
    const token = await mintInstallationToken(normalizedInstallationId, scope, context);
    if (cacheKey !== null) await writeCachedToken(cacheKey, token, context);
    return token;
  } finally {
    // Release the mint lock so the next refresh isn't blocked for the full TTL.
    if (heldLockKey !== null) {
      try {
        await withTimeout(getRedisConnection().del(heldLockKey), REDIS_TIMEOUT_MS);
      } catch (error) {
        log.warn("[GithubApp] Failed to release token mint lock (TTL will reclaim)", {
          ...context,
          error: errorMessage(error),
        });
      }
    }
  }
}

export async function getInstallationOctokit(
  installationId: InstallationId,
  scope: InstallationTokenScope
): Promise<Octokit> {
  return installationOctokit(await getInstallationToken(installationId, scope));
}

function installationOctokit(token: string): Octokit {
  return new Octokit({
    auth: token,
    userAgent: GITHUB_USER_AGENT,
    request: { fetch: createGithubFetch() },
  });
}

function isUnauthorizedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: number }).status === 401
  );
}

/**
 * Reactive 401 invalidate-and-retry wrapper for App-authenticated
 * GitHub calls. The eager webhook invalidation (invalidateInstallationToken on
 * installation.deleted/suspend) handles the known-revoked case; this covers a token
 * that goes stale mid-call (revocation or clock-skew expiry):
 *
 *   1. Mint an Octokit for `scope` and run `fn`.
 *   2. On a 401, invalidate the cached tokens, re-mint, and retry `fn` EXACTLY once.
 *   3. A second 401 → throw `SourceDisconnectedError` (genuinely deauthorized — no loop).
 *   4. Non-401 errors pass through untouched (no retry).
 *
 * Callers in the clone/sync/API paths route App calls through this instead of using
 * `getInstallationOctokit` directly. `context.projectId` enriches the disconnect error
 * when the caller has it; otherwise the installation id is used for context.
 */
export async function withInstallationAuth<T>(
  installationId: InstallationId,
  scope: InstallationTokenScope,
  fn: (octokit: Octokit) => Promise<T>,
  context?: { projectId?: string }
): Promise<T> {
  const logContext = tokenLogContext(normalizeInstallationId(installationId), scope);
  const octokit = await getInstallationOctokit(installationId, scope);
  try {
    return await fn(octokit);
  } catch (error) {
    if (!isUnauthorizedError(error)) throw error;

    log.warn(
      "[GithubApp] Installation call returned 401 — invalidating token and retrying once",
      logContext
    );
    const id = normalizeInstallationId(installationId);
    // Never retry the rejected token. If Redis cannot confirm the new
    // generation, use a fresh scoped token without reading or writing cache.
    const freshOctokit = await advanceTokenGeneration(id)
      ? await getInstallationOctokit(installationId, scope)
      : installationOctokit(await mintInstallationToken(id, scope, logContext));
    try {
      return await fn(freshOctokit);
    } catch (retryError) {
      if (isUnauthorizedError(retryError)) {
        log.warn(
          "[GithubApp] Installation still 401 after re-mint — source disconnected",
          logContext
        );
        throw new SourceDisconnectedError(
          context?.projectId ?? normalizeInstallationId(installationId),
          "source_disconnected"
        );
      }
      throw retryError;
    }
  }
}

/**
 * Make every cached token of the installation unreachable, so a
 * disconnected/suspended installation cannot keep serving a still-valid token for
 * the remainder of its 50-min TTL. One `INCR` on the generation counter: the next
 * call reads keys of the new generation, and the old keys expire on their TTL.
 * Best-effort: a Redis outage is logged, not thrown — the token expires
 * naturally and the caller's disconnect flow must still complete.
 */
export async function invalidateInstallationToken(installationId: InstallationId): Promise<void> {
  await advanceTokenGeneration(normalizeInstallationId(installationId));
}

async function advanceTokenGeneration(normalizedInstallationId: string): Promise<boolean> {
  try {
    const redis = getRedisConnection();
    await withTimeout(redis.incr(installationGenerationKey(normalizedInstallationId)), REDIS_TIMEOUT_MS);
    return true;
  } catch (error) {
    log.warn("[GithubApp] Failed to invalidate installation token cache", {
      installationId: normalizedInstallationId,
      error: errorMessage(error),
    });
    return false;
  }
}
