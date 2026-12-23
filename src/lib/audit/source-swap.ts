export interface ProjectSourceIdentity {
  repoType: string;
  repoPath?: string | null;
  githubRepoId?: bigint | number | string | null;
}

function coerceRepoId(value: ProjectSourceIdentity["githubRepoId"]) {
  if (value === null || value === undefined) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function parseGithubRepoPath(repoPath: string) {
  try {
    const url = new URL(repoPath.trim());
    if (url.hostname.toLowerCase() !== "github.com") return null;
    const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
    if (!owner || !rawRepo) return null;
    return {
      owner,
      repo: rawRepo.replace(/\.git$/i, ""),
    };
  } catch {
    return null;
  }
}

export function normalizeSourceRepoPath(repoPath: string | null | undefined) {
  if (!repoPath) return null;
  const trimmed = repoPath.trim();
  const githubRepo = parseGithubRepoPath(trimmed);
  if (githubRepo) {
    return `github:${githubRepo.owner.toLowerCase()}/${githubRepo.repo.toLowerCase()}`;
  }
  return trimmed.replace(/\/+$/, "");
}

export function isSameProjectSourceRepository(
  current: ProjectSourceIdentity,
  next: ProjectSourceIdentity
) {
  if (current.repoType === "github_app" && next.repoType === "github_app") {
    const currentRepoId = coerceRepoId(current.githubRepoId);
    const nextRepoId = coerceRepoId(next.githubRepoId);
    if (currentRepoId !== null && nextRepoId !== null) {
      return currentRepoId === nextRepoId;
    }
  }

  const currentPath = normalizeSourceRepoPath(current.repoPath);
  const nextPath = normalizeSourceRepoPath(next.repoPath);
  return currentPath !== null && currentPath === nextPath;
}
