import { describe, expect, it } from "vitest";

import {
  isSameProjectSourceRepository,
  normalizeSourceRepoPath,
} from "@/lib/audit/source-swap";

describe("source swap helpers", () => {
  it("normalizes GitHub URLs case-insensitively and ignores .git suffixes", () => {
    expect(normalizeSourceRepoPath("https://github.com/Acme/App.git")).toBe(
      "github:acme/app"
    );
    expect(normalizeSourceRepoPath("https://github.com/acme/app")).toBe(
      "github:acme/app"
    );
  });

  it("compares App to App swaps by GitHub repository id", () => {
    expect(
      isSameProjectSourceRepository(
        {
          repoType: "github_app",
          repoPath: "https://github.com/acme/app",
          githubRepoId: 1001n,
        },
        {
          repoType: "github_app",
          repoPath: "https://github.com/acme/renamed-app",
          githubRepoId: "1001",
        }
      )
    ).toBe(true);

    expect(
      isSameProjectSourceRepository(
        {
          repoType: "github_app",
          repoPath: "https://github.com/acme/app",
          githubRepoId: 1001n,
        },
        {
          repoType: "github_app",
          repoPath: "https://github.com/acme/app",
          githubRepoId: 1002n,
        }
      )
    ).toBe(false);
  });

  it("compares mixed source swaps by normalized path", () => {
    expect(
      isSameProjectSourceRepository(
        {
          repoType: "github_app",
          repoPath: "https://github.com/acme/app",
          githubRepoId: 1001n,
        },
        {
          repoType: "github_pat",
          repoPath: "https://github.com/ACME/app.git",
        }
      )
    ).toBe(true);
  });
});
