import { isGithubRepoType } from "@/lib/schemas/project";

export interface SourceLinkProject {
  repoType: string;
  repoPath: string;
  branch: string;
}

export interface SourceLinkFinding {
  filePath: string | null;
  lineNumber: number | null;
}

export interface SourceLink {
  url: string;
  label: string;
}

export function extractGithubSlug(repoPath: string): string | null {
  // Accepts forms: https://github.com/owner/repo[.git], git@github.com:owner/repo[.git], owner/repo
  const trimmed = repoPath.trim().replace(/\.git$/, "");
  const httpsMatch = trimmed.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)/);
  if (httpsMatch) return httpsMatch[1];
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/]+)/);
  if (sshMatch) return sshMatch[1];
  if (/^[^/]+\/[^/]+$/.test(trimmed)) return trimmed;
  return null;
}

function encodeSegments(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function buildSourceLink(
  project: SourceLinkProject,
  runBranch: string | null,
  finding: SourceLinkFinding,
): SourceLink | null {
  if (!finding.filePath) return null;
  // A finding can link only inside the repository, on either path separator.
  if (
    /^[/\\]|^[a-z]:/i.test(finding.filePath)
    || finding.filePath.split(/[/\\]/).includes("..")
  ) return null;
  const branch = runBranch || project.branch || "main";
  const lineSuffix = finding.lineNumber ? `#L${finding.lineNumber}` : "";

  if (isGithubRepoType(project.repoType)) {
    const slug = extractGithubSlug(project.repoPath);
    if (!slug) return null;
    // Encode each segment but keep `/` separators: branch names (feature/x) and
    // file paths both use slashes as real path delimiters in GitHub blob URLs.
    const encodedBranch = encodeSegments(branch);
    const encodedPath = encodeSegments(finding.filePath);
    return {
      url: `https://github.com/${slug}/blob/${encodedBranch}/${encodedPath}${lineSuffix}`,
      label: "Open on GitHub",
    };
  }

  if (project.repoType === "filesystem") {
    const absPath = project.repoPath.replace(/\/$/, "");
    const lineColon = finding.lineNumber ? `:${finding.lineNumber}` : "";
    // Encode segments (spaces, unicode) but keep `/` separators, same as the
    // GitHub branch above — a vscode:// URI with a raw space won't open.
    const encodedAbs = encodeSegments(absPath);
    const encodedPath = encodeSegments(finding.filePath);
    return {
      url: `vscode://file${encodedAbs}/${encodedPath}${lineColon}`,
      label: "Open in editor",
    };
  }

  return null;
}
