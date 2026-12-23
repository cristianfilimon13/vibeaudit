import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { foreignKnownRequestError } from "../../fixtures/prisma-errors";

vi.mock("@/lib/logger", () => ({
  log: { apiCall: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockInstallationFindFirst = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
    githubInstallation: {
      findFirst: (...args: unknown[]) => mockInstallationFindFirst(...args),
    },
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
  },
}));

const mockQueueAdd = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockQueueAdd }),
}));

// The access check asks GitHub; here it is mocked. The error response stays real.
const mockCheckCandidateGithubAccess = vi.hoisted(() => vi.fn());

vi.mock("@/lib/github/repo-access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-access")>();
  return {
    ...original,
    checkCandidateGithubAccess: (...args: unknown[]) =>
      mockCheckCandidateGithubAccess(...args),
  };
});

import { PATCH } from "@/app/api/projects/[id]/source/route";

const session = { user: { id: "user-1" } };
const baseProject = {
  id: "project-1",
  repoType: "github_app",
  repoPath: "https://github.com/acme/app",
  installationId: "inst-1",
  githubRepoId: 1001n,
  lastIndexedSha: "abc123",
};

function makeReq(body: unknown) {
  return new NextRequest("http://localhost/api/projects/project-1/source", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const makeCtx = () => ({ params: Promise.resolve({ id: "project-1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue(baseProject);
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockInstallationFindFirst.mockResolvedValue({
    id: "inst-2",
    suspendedAt: null,
    repositories: [
      { id: "1001", nameWithOwner: "acme/app" },
      { id: "1002", nameWithOwner: "acme/other" },
    ],
  });
  mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc-token" });
  mockCheckCandidateGithubAccess.mockResolvedValue({ ok: true, repoId: 1001n });
  mockProjectUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: baseProject.id,
    repoType: data.repoType,
    repoPath: data.repoPath,
    installationId: data.installationId,
    githubRepoId: data.githubRepoId,
    disconnectedAt: data.disconnectedAt,
    repoStatus: data.repoStatus,
    repoCloneError: data.repoCloneError,
    lastIndexedSha: baseProject.lastIndexedSha,
  }));
  mockQueueAdd.mockResolvedValue({});
});

describe("PATCH /api/projects/[id]/source", () => {
  it("refuses a request without a session before looking up the stored path", async () => {
    mockGetAuthSession.mockResolvedValueOnce(null);

    const response = await PATCH(makeReq({ repoType: "github_pat" }), makeCtx());

    expect(response.status).toBe(401);
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("keeps another owner's stored path private before validating a type-only change", async () => {
    mockGetAuthSession.mockResolvedValueOnce({ user: { id: "other-user", role: "ADMIN" } });
    mockProjectFindFirst.mockResolvedValueOnce(null);

    const response = await PATCH(makeReq({ repoType: "github_pat" }), makeCtx());

    expect(mockProjectFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: baseProject.id, userId: "other-user", deletedAt: null },
    }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Project not found" });
    expect(mockCheckCandidateGithubAccess).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("blocks source swaps while an audit is active", async () => {
    mockAuditRunFindFirst.mockResolvedValueOnce({
      id: "run-1",
      status: "RUNNING",
    });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
        githubRepoId: "1001",
      }),
      makeCtx()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("allows App to App swaps for the same GitHub repository id", async () => {
    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
        githubRepoId: "1001",
      }),
      makeCtx()
    );

    expect(res.status).toBe(200);
    expect(mockCheckCandidateGithubAccess).toHaveBeenCalledWith({
      userId: "user-1",
      installationDbId: "inst-2",
      repoPath: "https://github.com/acme/app",
      expectedRepoId: 1001n,
    });
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "project-1", userId: session.user.id, deletedAt: null },
        data: expect.objectContaining({
          repoType: "github_app",
          installationId: "inst-2",
          githubRepoId: 1001n,
          disconnectedAt: null,
          disconnectReason: null,
          repoStatus: "PENDING",
          repoCloneError: null,
        }),
      })
    );
    expect(mockProjectUpdate.mock.calls[0][0].data).not.toHaveProperty(
      "lastIndexedSha"
    );
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({
        projectId: "project-1",
        __sig: expect.any(String),
      })
    );
  });

  it("rejects App to App swaps for a different GitHub repository id", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({ ok: true, repoId: 1002n });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/other",
        installationId: "inst-2",
        githubRepoId: "1002",
      }),
      makeCtx()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "different_repo" });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("allows App to PAT swaps for the same normalized GitHub URL", async () => {
    const res = await PATCH(
      makeReq({
        repoType: "github_pat",
        repoPath: "https://github.com/ACME/app.git",
      }),
      makeCtx()
    );

    expect(res.status).toBe(200);
    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { githubTokenEncrypted: true },
    });
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoType: "github_pat",
          repoPath: "https://github.com/ACME/app.git",
          installationId: null,
          githubRepoId: null,
          disconnectedAt: null,
          disconnectReason: null,
          repoStatus: "PENDING",
        }),
      })
    );
    expect(mockCheckCandidateGithubAccess).not.toHaveBeenCalled();
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({
        projectId: "project-1",
        __sig: expect.any(String),
      })
    );
  });

  it("clears disconnectedAt while preserving lastIndexedSha on reconnect", async () => {
    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
      }),
      makeCtx()
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.project.disconnectedAt).toBeNull();
    expect(body.project.lastIndexedSha).toBe("abc123");
    expect(mockProjectUpdate.mock.calls[0][0].data).not.toHaveProperty(
      "lastIndexedSha"
    );
  });

  it("clears the disconnect reason with the disconnect time", async () => {
    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
        githubRepoId: "1001",
      }),
      makeCtx()
    );

    expect(res.status).toBe(200);
    const { data } = mockProjectUpdate.mock.calls[0][0];
    expect(data.disconnectedAt).toBeNull();
    expect(data.disconnectReason).toBeNull();
  });

  it("refuses the id of an own repository sent with the URL of another repository", async () => {
    // GitHub sees another id at the URL than the id the client sent.
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_repo_changed", status: 409 },
    });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/victim/private",
        installationId: "inst-2",
        githubRepoId: "1001",
      }),
      makeCtx()
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "repo_not_in_installation" });
    expect(mockCheckCandidateGithubAccess).toHaveBeenCalledWith({
      userId: "user-1",
      installationDbId: "inst-2",
      repoPath: "https://github.com/victim/private",
      expectedRepoId: 1001n,
    });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("refuses a cached repository the user cannot read on GitHub", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_access_lost", status: 409 },
    });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
      }),
      makeCtx()
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "repo_not_in_installation" });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("accepts a repository missing from the installation cache when the check passes", async () => {
    mockInstallationFindFirst.mockResolvedValueOnce({
      id: "inst-2",
      suspendedAt: null,
      repositories: [],
    });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
      }),
      makeCtx()
    );

    expect(res.status).toBe(200);
    expect(mockCheckCandidateGithubAccess).toHaveBeenCalledWith({
      userId: "user-1",
      installationDbId: "inst-2",
      repoPath: "https://github.com/acme/app",
      expectedRepoId: undefined,
    });
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ githubRepoId: 1001n }),
      })
    );
  });

  it("compares the project with the repository id GitHub gives for the path", async () => {
    // The cache still maps the path to the project's repository, but GitHub
    // now has another repository at that path.
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({ ok: true, repoId: 2002n });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
      }),
      makeCtx()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "different_repo" });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("answers 409 github_reauth_required when the GitHub token cannot be refreshed", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_reauth_required", status: 409 },
    });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
        githubRepoId: "1001",
      }),
      makeCtx()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "github_reauth_required" });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("answers 503 github_unavailable when GitHub cannot answer", async () => {
    mockCheckCandidateGithubAccess.mockResolvedValueOnce({
      ok: false,
      failure: { code: "github_unavailable", status: 503 },
    });

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
        githubRepoId: "1001",
      }),
      makeCtx()
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it.each([
    { body: { repoType: "github_pat" } },
    { body: { repoType: "github_app", installationId: "inst-2" } },
  ])("refuses the stored folder path as a $body.repoType URL", async ({ body }) => {
    mockProjectFindFirst.mockResolvedValue({
      ...baseProject,
      repoType: "filesystem",
      repoPath: "/srv/repos/app",
      installationId: null,
      githubRepoId: null,
    });

    const res = await PATCH(makeReq(body), makeCtx());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Validation failed",
      errors: {
        fieldErrors: {
          repoPath: ["Must be a GitHub URL (e.g. https://github.com/owner/repo or .git)"],
        },
      },
    });
    expect(mockCheckCandidateGithubAccess).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("keeps the stored GitHub URL when the body has no repoPath", async () => {
    const res = await PATCH(makeReq({ repoType: "github_pat" }), makeCtx());

    expect(res.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoType: "github_pat",
          repoPath: "https://github.com/acme/app",
        }),
      })
    );
  });

  it("uses the version after ownership recovery for the first source change", async () => {
    const recoveredAt = new Date(2);
    mockProjectFindFirst
      .mockResolvedValueOnce({ ...baseProject, updatedAt: new Date(1) })
      .mockResolvedValue({ ...baseProject, updatedAt: recoveredAt });

    const response = await PATCH(makeReq({ repoType: "github_pat" }), makeCtx());
    expect(response.status).toBe(200);
    expect(mockProjectUpdate.mock.calls[0][0].where.updatedAt).toEqual(recoveredAt);
    expect(mockQueueAdd).toHaveBeenCalledOnce();
  });

  it("returns a conflict when settings change during source validation", async () => {
    const version = new Date("2026-12-18T00:00:00Z");
    let currentVersion = version;
    mockProjectFindFirst.mockResolvedValue({ ...baseProject, updatedAt: version });
    mockCheckCandidateGithubAccess.mockImplementationOnce(async () => {
      currentVersion = new Date(version.getTime() + 1);
      return { ok: true, repoId: 1001n };
    });
    mockProjectUpdate.mockImplementationOnce(async ({ where }) => {
      if (where.updatedAt !== currentVersion) throw foreignKnownRequestError("P2025");
      throw new Error("The stale source update should not succeed");
    });

    const response = await PATCH(makeReq({
      repoType: "github_app", installationId: "inst-2",
    }), makeCtx());

    expect(response.status).toBe(409);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("answers 500 when the check fails outside GitHub", async () => {
    mockCheckCandidateGithubAccess.mockRejectedValueOnce(new Error("connection reset"));

    const res = await PATCH(
      makeReq({
        repoType: "github_app",
        repoPath: "https://github.com/acme/app",
        installationId: "inst-2",
      }),
      makeCtx()
    );

    expect(res.status).toBe(500);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });
});

vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: async () => null }));

vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLockStrict: async () => ({ status: "idle" }) }));
