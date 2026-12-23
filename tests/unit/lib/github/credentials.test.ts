import { beforeEach, describe, expect, it, vi } from "vitest";

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
    },
  },
}));

const mockDecryptToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crypto/token-encryption", () => ({
  decryptToken: (...args: unknown[]) => mockDecryptToken(...args),
}));

const mockGetInstallationToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({
  getInstallationToken: (...args: unknown[]) => mockGetInstallationToken(...args),
}));

const mockLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ log: mockLog }));

import {
  getCredentialForProject,
  MissingPatError,
  ProjectCredentialError,
  SourceDisconnectedError,
} from "@/lib/github/credentials";

beforeEach(() => {
  vi.clearAllMocks();
  mockDecryptToken.mockReturnValue("ghp_decrypted");
  mockGetInstallationToken.mockResolvedValue("app-token");
});

describe("getCredentialForProject", () => {
  it("returns fs for filesystem projects", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({
      id: "project-1",
      repoType: "filesystem",
      disconnectedAt: null,
      user: { githubTokenEncrypted: null },
      installation: null,
    });

    await expect(getCredentialForProject("project-1")).resolves.toEqual({
      kind: "fs",
    });
  });

  it("returns decrypted PAT credentials for github_pat projects", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({
      id: "project-1",
      repoType: "github_pat",
      disconnectedAt: null,
      user: { githubTokenEncrypted: "encrypted" },
      installation: null,
    });

    await expect(getCredentialForProject("project-1")).resolves.toEqual({
      kind: "pat",
      token: "ghp_decrypted",
    });
    expect(mockDecryptToken).toHaveBeenCalledWith("encrypted");
  });

  it("throws an explicit error when a github_pat project has no PAT", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({
      id: "project-1",
      repoType: "github_pat",
      disconnectedAt: null,
      user: { githubTokenEncrypted: null },
      installation: null,
    });

    await expect(getCredentialForProject("project-1")).rejects.toBeInstanceOf(
      MissingPatError
    );
  });

  it("returns installation credentials for active github_app projects", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({
      id: "project-1",
      userId: "user-1",
      repoType: "github_app",
      githubRepoId: 555n,
      disconnectedAt: null,
      user: { githubTokenEncrypted: null },
      installation: {
        installationId: 123n,
        userId: "user-1",
        suspendedAt: null,
        deletedAt: null,
      },
    });

    await expect(getCredentialForProject("project-1")).resolves.toEqual({
      kind: "app",
      installationId: 123n,
      token: "app-token",
    });
  });

  // A token for the project's repository only, read-only: never a token on the
  // whole installation.
  describe("the scope of the installation token", () => {
    function activeAppProject(githubRepoId: bigint | null) {
      return {
        id: "project-1",
        userId: "user-1",
        repoType: "github_app",
        githubRepoId,
        disconnectedAt: null,
        user: { githubTokenEncrypted: null },
        installation: {
          installationId: 123n,
          userId: "user-1",
          suspendedAt: null,
          deletedAt: null,
        },
      };
    }

    it("asks for a token on the project's repository", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(activeAppProject(555n));

      await getCredentialForProject("project-1");

      expect(mockProjectFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ githubRepoId: true }),
        })
      );
      expect(mockGetInstallationToken).toHaveBeenCalledWith(123n, {
        kind: "repository",
        repositoryId: 555n,
      });
    });

    it("answers github_repo_changed without a token when the repository id is not stored", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(activeAppProject(null));

      await expect(getCredentialForProject("project-1")).resolves.toEqual({
        kind: "disconnected",
        reason: "github_repo_changed",
      });
      expect(mockGetInstallationToken).not.toHaveBeenCalled();
    });

    it("answers github_access_lost when GitHub refuses a token for the repository", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(activeAppProject(555n));
      mockGetInstallationToken.mockRejectedValueOnce(
        new SourceDisconnectedError("123", "source_disconnected")
      );

      await expect(getCredentialForProject("project-1")).resolves.toEqual({
        kind: "disconnected",
        reason: "github_access_lost",
      });
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ projectId: "project-1" })
      );
    });

    it("lets another token failure reach the caller", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(activeAppProject(555n));
      mockGetInstallationToken.mockRejectedValueOnce(new Error("GitHub is down"));

      await expect(getCredentialForProject("project-1")).rejects.toThrow("GitHub is down");
    });
  });

  it("returns disconnected when the project is disconnected", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({
      id: "project-1",
      userId: "user-1",
      repoType: "github_app",
      disconnectedAt: new Date("2026-05-01T00:00:00.000Z"),
      user: { githubTokenEncrypted: null },
      installation: {
        installationId: 123n,
        userId: "user-1",
        suspendedAt: null,
        deletedAt: null,
      },
    });

    await expect(getCredentialForProject("project-1")).resolves.toEqual({
      kind: "disconnected",
      reason: "source_disconnected",
    });
  });

  it("returns disconnected when the installation is suspended", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({
      id: "project-1",
      userId: "user-1",
      repoType: "github_app",
      disconnectedAt: null,
      user: { githubTokenEncrypted: null },
      installation: {
        installationId: 123n,
        userId: "user-1",
        suspendedAt: new Date("2026-05-01T00:00:00.000Z"),
        deletedAt: null,
      },
    });

    await expect(getCredentialForProject("project-1")).resolves.toEqual({
      kind: "disconnected",
      reason: "installation_suspended",
    });
  });

  // Workers, the watchdog and the auto-start chain have no request user. The
  // owner compare here is the only check those phases get.
  describe("the owner of the installation", () => {
    function appProject(overrides: {
      disconnectedAt?: Date | null;
      installationUserId: string;
      suspendedAt?: Date | null;
    }) {
      return {
        id: "project-1",
        userId: "user-1",
        repoType: "github_app",
        githubRepoId: 555n,
        disconnectedAt: overrides.disconnectedAt ?? null,
        user: { githubTokenEncrypted: null },
        installation: {
          installationId: 123n,
          userId: overrides.installationUserId,
          suspendedAt: overrides.suspendedAt ?? null,
          deletedAt: null,
        },
      };
    }

    it("returns installation_not_owned when another user owns the installation", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(
        appProject({ installationUserId: "user-2" })
      );

      await expect(getCredentialForProject("project-1")).resolves.toEqual({
        kind: "disconnected",
        reason: "installation_not_owned",
      });
      expect(mockGetInstallationToken).not.toHaveBeenCalled();
    });

    it("returns app credentials when the project owner owns the installation", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(
        appProject({ installationUserId: "user-1" })
      );

      await expect(getCredentialForProject("project-1")).resolves.toEqual({
        kind: "app",
        installationId: 123n,
        token: "app-token",
      });
    });

    it("a set disconnectedAt wins over another user's installation", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(
        appProject({
          disconnectedAt: new Date("2026-05-01T00:00:00.000Z"),
          installationUserId: "user-2",
        })
      );

      await expect(getCredentialForProject("project-1")).resolves.toEqual({
        kind: "disconnected",
        reason: "source_disconnected",
      });
    });

    // The owner of the project cannot unsuspend an installation of another user.
    it("another user's suspended installation reads as installation_not_owned", async () => {
      mockProjectFindFirst.mockResolvedValueOnce(
        appProject({
          installationUserId: "user-2",
          suspendedAt: new Date("2026-05-01T00:00:00.000Z"),
        })
      );

      await expect(getCredentialForProject("project-1")).resolves.toEqual({
        kind: "disconnected",
        reason: "installation_not_owned",
      });
    });
  });

  it("throws when the project is not found", async () => {
    mockProjectFindFirst.mockResolvedValueOnce(null);

    await expect(getCredentialForProject("project-1")).rejects.toBeInstanceOf(
      ProjectCredentialError
    );
  });
});
