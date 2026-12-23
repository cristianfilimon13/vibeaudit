import { createUserOctokit } from "@/lib/github/client";
import { log } from "@/lib/logger";
import { getRedisConnection } from "@/lib/queue/client";

export interface GitHubRepoDiscoveryInput {
  pat: string;
  org?: string | null;
  q?: string | null;
  page?: number;
  includeArchived?: boolean;
}

export interface GitHubRepoDiscoveryItem {
  nameWithOwner: string;
  stars: number;
  updatedAt: string | null;
  defaultBranch: string;
  language: string | null;
  sizeKb: number;
  archived: boolean;
  private: boolean;
}

export interface GitHubRepoDiscoveryResult {
  repos: GitHubRepoDiscoveryItem[];
  hasMore: boolean;
}

const perPage = 20;
// Repo-discovery cache in Redis (an in-process Map is lost on restart and not
// shared across workers), with a 60s TTL and a SET NX
// single-flight guard so concurrent misses for the same query fan out to ONE
// GitHub call. Fail-open: any Redis error falls through to a live GitHub call,
// matching the previous in-memory miss behavior.
const CACHE_TTL_SECONDS = 60;
const LOCK_TTL_SECONDS = 30;
const FILL_POLL_ATTEMPTS = 3;
const FILL_POLL_INTERVAL_MS = 500;
const CACHE_KEY_PREFIX = "repo-discovery:";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function cacheKeyFor(
  userId: string,
  org: string,
  q: string,
  page: number,
  includeArchived: boolean
): string {
  return `${CACHE_KEY_PREFIX}${userId}:${org}:${q}:${page}:${includeArchived ? 1 : 0}`;
}

function parseCached(raw: string | null): GitHubRepoDiscoveryResult | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as GitHubRepoDiscoveryResult;
  } catch {
    return null;
  }
}

/**
 * Clear all repo-discovery cache entries (`repo-discovery:*`) via SCAN (never
 * KEYS, which blocks Redis). Best-effort; entries also self-expire via TTL.
 */
export async function clearRepoDiscoveryCache(): Promise<void> {
  try {
    const redis = getRedisConnection();
    const keys: string[] = [];
    let cursor = "0";
    do {
      const [next, batch] = await redis.scan(
        cursor,
        "MATCH",
        `${CACHE_KEY_PREFIX}*`,
        "COUNT",
        100
      );
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");
    if (keys.length > 0) await redis.del(...keys);
  } catch (error) {
    log.warn("[RepoDiscovery] Failed to clear discovery cache", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function fetchFromGitHub(
  input: GitHubRepoDiscoveryInput,
  page: number,
  q: string | undefined,
  org: string | undefined,
  includeArchived: boolean
): Promise<GitHubRepoDiscoveryResult> {
  const octokit = createUserOctokit(input.pat);
  const response = org
    ? await octokit.repos.listForOrg({
        org,
        page,
        per_page: perPage,
        sort: "updated",
        direction: "desc",
      })
    : await octokit.repos.listForAuthenticatedUser({
        page,
        per_page: perPage,
        sort: "updated",
        direction: "desc",
        affiliation: "owner,collaborator,organization_member",
      });

  const repos = response.data
    .filter((repo) => {
      if (!q) return true;
      return repo.full_name.toLowerCase().includes(q.toLowerCase());
    })
    .filter((repo) => includeArchived || !repo.archived)
    .map((repo) => ({
      nameWithOwner: repo.full_name,
      stars: repo.stargazers_count ?? 0,
      updatedAt: repo.updated_at ?? null,
      defaultBranch: repo.default_branch ?? "main",
      language: repo.language ?? null,
      sizeKb: repo.size ?? 0,
      archived: repo.archived ?? false,
      private: repo.private ?? true,
    }));

  return {
    repos,
    hasMore: response.data.length === perPage,
  };
}

export async function discoverGitHubRepos(
  userId: string,
  input: GitHubRepoDiscoveryInput
): Promise<GitHubRepoDiscoveryResult> {
  const page = Math.max(1, input.page ?? 1);
  const q = input.q?.trim();
  const org = input.org?.trim();
  const includeArchived = input.includeArchived ?? false;
  const cacheKey = cacheKeyFor(userId, org ?? "", q ?? "", page, includeArchived);
  const lockKey = `lock:${cacheKey}`;

  // 1. Cache read (fail-open on Redis error → live call below).
  try {
    const cached = parseCached(await getRedisConnection().get(cacheKey));
    if (cached) return cached;
  } catch (error) {
    log.warn("[RepoDiscovery] Redis cache unavailable; fetching live", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return fetchFromGitHub(input, page, q, org, includeArchived);
  }

  // 2. Single-flight: only the lock winner hits GitHub; concurrent callers poll
  // the cache for the winner's result. Redis error → fetch without a lock.
  let holdsLock = false;
  try {
    const acquired = await getRedisConnection().set(
      lockKey,
      "1",
      "EX",
      LOCK_TTL_SECONDS,
      "NX"
    );
    holdsLock = acquired === "OK";
    if (!holdsLock) {
      for (let attempt = 0; attempt < FILL_POLL_ATTEMPTS; attempt += 1) {
        await sleep(FILL_POLL_INTERVAL_MS);
        const cached = parseCached(await getRedisConnection().get(cacheKey));
        if (cached) return cached;
      }
      // Winner is slow or crashed: fall through and fetch ourselves rather than
      // block the caller past the lock TTL.
    }
  } catch (error) {
    log.warn("[RepoDiscovery] single-flight unavailable; fetching without lock", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  try {
    const value = await fetchFromGitHub(input, page, q, org, includeArchived);
    try {
      await getRedisConnection().set(
        cacheKey,
        JSON.stringify(value),
        "EX",
        CACHE_TTL_SECONDS
      );
    } catch (error) {
      log.warn("[RepoDiscovery] Failed to write discovery cache", {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return value;
  } finally {
    if (holdsLock) {
      try {
        await getRedisConnection().del(lockKey);
      } catch (error) {
        log.warn("[RepoDiscovery] Failed to release discovery lock (TTL reclaims)", {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
