import { listRemoteBranches } from "@/lib/github/repo-manager";

// The branches of a repo, read with the caller's own GitHub token. The token is
// the only credential: a project id would hand out that project's credential to
// whoever names it.
export interface GitHubBranchDiscoveryInput {
  pat: string;
  url: string;
}

export interface GitHubBranchDiscoveryResult {
  branches: string[];
  defaultBranch: string;
}

interface CacheEntry {
  expiresAt: number;
  value: GitHubBranchDiscoveryResult;
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 512;

const cache = new Map<string, CacheEntry>();

export function clearBranchDiscoveryCache() {
  cache.clear();
}

function evictExpiredAndEnforceCap() {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  while (cache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

export async function discoverGitHubBranches(
  userId: string,
  input: GitHubBranchDiscoveryInput
): Promise<GitHubBranchDiscoveryResult> {
  // Checked before the cache, so a call without a token never gets an answer.
  if (!input.pat) {
    throw new Error("No GitHub credential available for branch discovery");
  }

  const key = `${userId}:${input.url.trim().toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    // Touch entry to keep it warm in insertion order for LRU semantics.
    cache.delete(key);
    cache.set(key, cached);
    return cached.value;
  }

  const branches = await listRemoteBranches({
    url: input.url,
    pat: input.pat,
  });

  const defaultBranch = pickDefaultBranch(branches);
  const value = { branches, defaultBranch };
  evictExpiredAndEnforceCap();
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  return value;
}

function pickDefaultBranch(branches: string[]) {
  if (branches.includes("main")) return "main";
  if (branches.includes("master")) return "master";
  return branches[0] ?? "main";
}
