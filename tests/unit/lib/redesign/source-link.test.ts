import { describe, it, expect } from "vitest";

import {
  buildSourceLink,
  extractGithubSlug,
} from "@/lib/redesign/source-link";

describe("extractGithubSlug", () => {
  it("extracts slug from https URL", () => {
    expect(extractGithubSlug("https://github.com/owner/repo")).toBe("owner/repo");
  });

  it("extracts slug from https URL with .git suffix", () => {
    expect(extractGithubSlug("https://github.com/owner/repo.git")).toBe("owner/repo");
  });

  it("extracts slug from http URL", () => {
    expect(extractGithubSlug("http://github.com/owner/repo")).toBe("owner/repo");
  });

  it("extracts slug from ssh URL", () => {
    expect(extractGithubSlug("git@github.com:owner/repo")).toBe("owner/repo");
  });

  it("extracts slug from ssh URL with .git", () => {
    expect(extractGithubSlug("git@github.com:owner/repo.git")).toBe("owner/repo");
  });

  it("returns plain owner/repo as-is", () => {
    expect(extractGithubSlug("owner/repo")).toBe("owner/repo");
  });

  it("trims whitespace", () => {
    expect(extractGithubSlug("  owner/repo  ")).toBe("owner/repo");
  });

  it("returns null for arbitrary path", () => {
    expect(extractGithubSlug("/var/lib/repo")).toBe(null);
  });

  it("returns null for empty string", () => {
    expect(extractGithubSlug("")).toBe(null);
  });
});

describe("buildSourceLink", () => {
  const ghProject = {
    repoType: "github_app",
    repoPath: "https://github.com/foo/bar",
    branch: "main",
  };

  describe.each([
    ghProject,
    { ...ghProject, repoType: "github_pat" },
    { repoType: "filesystem", repoPath: "/Users/me/proj", branch: "main" },
  ])("repository-relative paths for $repoType", (project) => {
    it.each([
      "/etc/passwd",
      "\\etc\\passwd",
      "//server/share/file.ts",
      "\\\\server\\share\\file.ts",
      "C:\\repo\\file.ts",
      "c:/repo/file.ts",
      "Z:relative.ts",
      "../secrets.txt",
      "src/../../x",
      "src\\..\\x",
      "src/..\\x",
      "src\\../x",
      "..",
      "src/..",
    ])("returns no link for %j", (filePath) => {
      expect(buildSourceLink(project, null, { filePath, lineNumber: 12 })).toBeNull();
    });
  });

  it("keeps a normal repository-relative source path link", () => {
    expect(buildSourceLink(ghProject, null, {
      filePath: "src/app/page.tsx",
      lineNumber: 12,
    })?.url).toBe("https://github.com/foo/bar/blob/main/src/app/page.tsx#L12");
  });

  it("keeps literal periods in filenames and URL-encodes relative backslashes", () => {
    expect(buildSourceLink(ghProject, null, {
      filePath: "src\\file..test.ts",
      lineNumber: null,
    })?.url).toBe("https://github.com/foo/bar/blob/main/src%5Cfile..test.ts");
  });

  it("returns null when finding has no filePath", () => {
    const link = buildSourceLink(
      ghProject,
      null,
      { filePath: null, lineNumber: 10 },
    );
    expect(link).toBe(null);
  });

  it("builds github URL for github_app repo with runBranch", () => {
    const link = buildSourceLink(
      ghProject,
      "feature/x",
      { filePath: "src/index.ts", lineNumber: 42 },
    );
    expect(link).toEqual({
      url: "https://github.com/foo/bar/blob/feature/x/src/index.ts#L42",
      label: "Open on GitHub",
    });
  });

  it("falls back to project.branch when runBranch is null", () => {
    const link = buildSourceLink(
      ghProject,
      null,
      { filePath: "src/index.ts", lineNumber: null },
    );
    expect(link?.url).toBe("https://github.com/foo/bar/blob/main/src/index.ts");
  });

  it("falls back to 'main' when both runBranch and project.branch are empty", () => {
    const link = buildSourceLink(
      { ...ghProject, branch: "" },
      null,
      { filePath: "src/index.ts", lineNumber: 5 },
    );
    expect(link?.url).toBe("https://github.com/foo/bar/blob/main/src/index.ts#L5");
  });

  it("builds github URL for github_pat repo", () => {
    const link = buildSourceLink(
      { repoType: "github_pat", repoPath: "owner/repo", branch: "dev" },
      null,
      { filePath: "a/b.ts", lineNumber: 1 },
    );
    expect(link).toEqual({
      url: "https://github.com/owner/repo/blob/dev/a/b.ts#L1",
      label: "Open on GitHub",
    });
  });

  it("URL-encodes branch names containing special characters", () => {
    const link = buildSourceLink(
      ghProject,
      "feature/#42",
      { filePath: "src/index.ts", lineNumber: 7 },
    );
    expect(link?.url).toBe(
      "https://github.com/foo/bar/blob/feature/%2342/src/index.ts#L7",
    );
  });

  it("URL-encodes file path segments while preserving slashes", () => {
    const link = buildSourceLink(
      ghProject,
      "main",
      { filePath: "src/my file.ts", lineNumber: null },
    );
    expect(link?.url).toBe(
      "https://github.com/foo/bar/blob/main/src/my%20file.ts",
    );
  });

  it("returns null for github repo when slug cannot be extracted", () => {
    const link = buildSourceLink(
      { repoType: "github_app", repoPath: "/var/lib/repo", branch: "main" },
      null,
      { filePath: "a.ts", lineNumber: 1 },
    );
    expect(link).toBe(null);
  });

  it("builds vscode:// URL for filesystem repo with line number", () => {
    const link = buildSourceLink(
      { repoType: "filesystem", repoPath: "/Users/me/proj", branch: "main" },
      null,
      { filePath: "src/x.ts", lineNumber: 10 },
    );
    expect(link).toEqual({
      url: "vscode://file/Users/me/proj/src/x.ts:10",
      label: "Open in editor",
    });
  });

  it("URL-encodes spaces in filesystem absPath and file path", () => {
    const link = buildSourceLink(
      { repoType: "filesystem", repoPath: "/Users/John Doe/proj", branch: "main" },
      null,
      { filePath: "src/my file.ts", lineNumber: 10 },
    );
    expect(link?.url).toBe(
      "vscode://file/Users/John%20Doe/proj/src/my%20file.ts:10",
    );
  });

  it("trims trailing slash from filesystem repoPath", () => {
    const link = buildSourceLink(
      { repoType: "filesystem", repoPath: "/Users/me/proj/", branch: "main" },
      null,
      { filePath: "x.ts", lineNumber: null },
    );
    expect(link?.url).toBe("vscode://file/Users/me/proj/x.ts");
  });

  it("returns null for unknown repoType", () => {
    const link = buildSourceLink(
      { repoType: "gitlab", repoPath: "owner/repo", branch: "main" },
      null,
      { filePath: "x.ts", lineNumber: 1 },
    );
    expect(link).toBe(null);
  });
});
