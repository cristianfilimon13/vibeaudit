import { createUserOctokit } from "@/lib/github/client";
import type { RepoDetectInput } from "@/lib/schemas/repo-detect";

export interface RepoDetectResult {
  name: string;
  branches: string[];
  loc: number;
  files: number;
  languages: Array<{ name: string; percent: number }>;
  estimateMinutes: number;
}

export async function detectRepository(
  input: RepoDetectInput,
  pat?: string | null
): Promise<RepoDetectResult> {
  // Both sources name a GitHub repository: `github` as owner/repo, `url` as a
  // github.com URL. parseGitHubRepo accepts either form.
  return detectGitHubRepo(input.target, pat);
}

async function detectGitHubRepo(
  target: string,
  pat?: string | null
): Promise<RepoDetectResult> {
  if (!pat) throw new Error("No GitHub token configured");
  const parsed = parseGitHubRepo(target);
  if (!parsed) throw new Error("Target must be a GitHub repository URL or owner/repo");

  const octokit = createUserOctokit(pat);
  const [repo, branches, languages] = await Promise.all([
    octokit.repos.get({ owner: parsed.owner, repo: parsed.repo }),
    octokit.repos.listBranches({ owner: parsed.owner, repo: parsed.repo, per_page: 50 }),
    octokit.repos.listLanguages({ owner: parsed.owner, repo: parsed.repo }),
  ]);

  const languageEntries = Object.entries(languages.data as Record<string, number>);
  const totalBytes = languageEntries.reduce((sum, [, bytes]) => sum + bytes, 0);
  const loc = Math.max(0, Math.round((repo.data.size ?? 0) * 20));

  return {
    name: repo.data.name,
    branches: branches.data.map((branch) => branch.name),
    loc,
    files: 0,
    languages:
      totalBytes === 0
        ? []
        : languageEntries
            .map(([name, bytes]) => ({
              name,
              percent: Math.round((bytes / totalBytes) * 1000) / 10,
            }))
            .sort((a, b) => b.percent - a.percent),
    estimateMinutes: estimateMinutes(loc),
  };
}

function parseGitHubRepo(target: string) {
  const shorthand = target.match(/^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  if (shorthand) return { owner: shorthand[1], repo: shorthand[2] };

  try {
    const url = new URL(target);
    if (url.hostname !== "github.com") return null;
    const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
    if (!owner || !rawRepo) return null;
    return { owner, repo: rawRepo.replace(/\.git$/, "") };
  } catch {
    return null;
  }
}

function estimateMinutes(loc: number) {
  return Math.max(1, Math.min(45, Math.ceil(loc / 2_500)));
}
