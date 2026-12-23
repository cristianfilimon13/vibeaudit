import { beforeEach, describe, expect, it, vi } from "vitest";

const mockListRemoteBranches = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-manager", () => ({
  listRemoteBranches: (...args: unknown[]) => mockListRemoteBranches(...args),
}));

// The project shim gives a project's credential without checking who asks for
// it. Branch discovery must never reach it: the caller's own token is the only
// credential it uses.
const mockGetCredentialForProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: (...args: unknown[]) => mockGetCredentialForProject(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  clearBranchDiscoveryCache,
  discoverGitHubBranches,
  type GitHubBranchDiscoveryInput,
} from "@/lib/github/branch-discovery";

const REPO_URL = "https://github.com/acme/app";

beforeEach(() => {
  vi.clearAllMocks();
  clearBranchDiscoveryCache();
  mockListRemoteBranches.mockResolvedValue(["develop", "main"]);
  mockGetCredentialForProject.mockResolvedValue({
    kind: "app",
    token: "app-token",
    installationId: 123n,
  });
});

describe("discoverGitHubBranches", () => {
  it("uses the provided PAT", async () => {
    await expect(
      discoverGitHubBranches("user-1", { url: REPO_URL, pat: "ghp_token" })
    ).resolves.toEqual({
      branches: ["develop", "main"],
      defaultBranch: "main",
    });

    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    expect(mockListRemoteBranches).toHaveBeenCalledWith({ url: REPO_URL, pat: "ghp_token" });
  });

  it.each([
    ["no PAT", { url: REPO_URL }],
    ["an empty PAT", { url: REPO_URL, pat: "" }],
  ])("refuses an input with %s before any network call", async (_label, input) => {
    await expect(
      discoverGitHubBranches("user-1", input as GitHubBranchDiscoveryInput)
    ).rejects.toThrow("No GitHub credential available for branch discovery");

    expect(mockListRemoteBranches).not.toHaveBeenCalled();
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
  });

  it("does not take a credential from a project id", async () => {
    const input = { url: REPO_URL, projectId: "project-of-another-user" };

    await expect(
      discoverGitHubBranches("user-1", input as unknown as GitHubBranchDiscoveryInput)
    ).rejects.toThrow("No GitHub credential available for branch discovery");

    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    expect(mockListRemoteBranches).not.toHaveBeenCalled();
  });

  it("does not serve a cached answer to a call without a PAT", async () => {
    await discoverGitHubBranches("user-1", { url: REPO_URL, pat: "ghp_token" });

    await expect(
      discoverGitHubBranches("user-1", { url: REPO_URL } as GitHubBranchDiscoveryInput)
    ).rejects.toThrow("No GitHub credential available for branch discovery");

    expect(mockListRemoteBranches).toHaveBeenCalledOnce();
  });
});
