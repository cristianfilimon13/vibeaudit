import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const envState = vi.hoisted(() => ({
  DEFAULT_PROJECT_CAP_USD: 10,
  AUDIT_AUTO_START_ENABLED: false,
  AUDIT_GRAPH_INDEXING_ENABLED: false,
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    DEFAULT_PROJECT_CAP_USD: envState.DEFAULT_PROJECT_CAP_USD,
    AUDIT_AUTO_START_ENABLED: envState.AUDIT_AUTO_START_ENABLED,
    AUDIT_GRAPH_INDEXING_ENABLED: envState.AUDIT_GRAPH_INDEXING_ENABLED,
  }),
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockFilesystemDisabledError = vi.hoisted(
  () =>
    class MockFilesystemDisabledError extends Error {
      constructor() {
        super("Filesystem projects are disabled");
        this.name = "FilesystemDisabledError";
      }
    }
);

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockAssertFilesystemRepoAllowed = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/tools/path-guard", () => ({
  assertFilesystemRepoAllowed: (...args: unknown[]) =>
    mockAssertFilesystemRepoAllowed(...args),
  FilesystemDisabledError: mockFilesystemDisabledError,
}));

const mockProjectCreate = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockInstallationFindFirst = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      create: (...args: unknown[]) => mockProjectCreate(...args),
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      findMany: async () => [],
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      findMany: async () => [],
    },
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
    githubInstallation: {
      findFirst: (...args: unknown[]) => mockInstallationFindFirst(...args),
    },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

const mockDecryptToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crypto/token-encryption", () => ({
  decryptToken: (...args: unknown[]) => mockDecryptToken(...args),
}));

const mockListRemoteBranches = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-manager", () => ({
  listRemoteBranches: (...args: unknown[]) => mockListRemoteBranches(...args),
}));

const mockReposGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/client", () => ({
  createUserOctokit: () => ({
    repos: {
      get: (...args: unknown[]) => mockReposGet(...args),
    },
  }),
}));

const mockHasAnthropicApiKey = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/anthropic-key", () => ({
  hasAnthropicApiKey: (...args: unknown[]) => mockHasAnthropicApiKey(...args),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@/lib/queue/repo-clone-queue", async () => {
  const { enqueueProjectJob } = await import("@/lib/queue/signing");
  return {
    getRepoCloneQueue: () => ({ add: mockQueueAdd }),
    enqueueManualClone: (projectId: string) => enqueueProjectJob(
      { name: "repo-clone", add: mockQueueAdd }, "clone", { projectId },
      { deduplication: { id: `manual-clone:${projectId}` } },
    ),
  };
});

vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: vi.fn() }),
}));

vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: vi.fn() }),
}));

// The create limit has its own test (projects-create-rate-limit.test.ts). The
// real limiter would count these requests in whatever Redis REDIS_URL names.
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
}));

import { POST } from "@/app/api/projects/route";
import { PATCH } from "@/app/api/projects/[id]/source/route";

const session = { user: { id: "user-1" } };

function makePostReq(body: unknown) {
  return new NextRequest("http://localhost/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makePatchReq(body: unknown) {
  return new NextRequest("http://localhost/api/projects/project-1/source", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const patchContext = { params: Promise.resolve({ id: "project-1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockAssertFilesystemRepoAllowed.mockResolvedValue("/safe/repos/project");
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_sdk",
    backend: "claude_sdk",
    source: "environment",
  });
  mockDecryptToken.mockReturnValue("ghp_decrypted");
  mockHasAnthropicApiKey.mockResolvedValue(true);
  mockReposGet.mockResolvedValue({ data: { size: 100 } });
  mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc-token" });
  mockListRemoteBranches.mockResolvedValue(["main"]);
  mockProjectFindFirst.mockResolvedValue(null);
  mockProjectCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "project-1",
    ...data,
  }));
  mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "project-1",
    lastIndexedSha: "sha-1",
    disconnectedAt: null,
    repoCloneError: null,
    githubRepoId: null,
    installationId: null,
    ...data,
  }));
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockInstallationFindFirst.mockResolvedValue({
    id: "inst-1",
    suspendedAt: null,
    repositories: [{ id: "1001", nameWithOwner: "acme/repo" }],
  });
  mockTransaction.mockImplementation(async (callback: unknown) => {
    if (typeof callback === "function") {
      const tx = {
        project: { create: mockProjectCreate, findMany: async () => [] },
        auditRun: { create: vi.fn(), update: vi.fn(), findMany: async () => [] },
      };
      return callback(tx);
    }

    return callback;
  });
});

describe("filesystem project gate", () => {
  it("returns filesystem_disabled and creates no project row when create is blocked", async () => {
    mockAssertFilesystemRepoAllowed.mockRejectedValue(
      new mockFilesystemDisabledError()
    );

    const response = await POST(
      makePostReq({
        name: "FS project",
        repoType: "filesystem",
        repoPath: "/",
        branch: "main",
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "filesystem_disabled" });
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("persists the resolved filesystem path when create is allowed", async () => {
    mockAssertFilesystemRepoAllowed.mockResolvedValue("/safe/repos/resolved-project");

    const response = await POST(
      makePostReq({
        name: "FS project",
        repoType: "filesystem",
        repoPath: "/raw/input",
        branch: "main",
      })
    );

    expect(response.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoPath: "/safe/repos/resolved-project",
        }),
      })
    );
  });

  // The folder browser hands out exact paths, and a folder name may end in a
  // space. A trim here would point the project at a sibling folder.
  it("checks a filesystem path byte for byte, trailing space included", async () => {
    mockAssertFilesystemRepoAllowed.mockResolvedValue("/srv/code/shop ");

    const response = await POST(
      makePostReq({
        name: "shop",
        repoType: "filesystem",
        repoPath: "/srv/code/shop ",
        branch: "main",
      })
    );

    expect(response.status).toBe(201);
    expect(mockAssertFilesystemRepoAllowed).toHaveBeenCalledWith("/srv/code/shop ");
  });

  it("keeps github_pat project creation working", async () => {
    const response = await POST(
      makePostReq({
        name: "GitHub project",
        repoType: "github_pat",
        repoPath: "https://github.com/acme/repo.git",
        branch: "main",
      })
    );

    expect(response.status).toBe(201);
    expect(mockListRemoteBranches).toHaveBeenCalled();
    expect(mockProjectCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoType: "github_pat",
          repoPath: "https://github.com/acme/repo.git",
        }),
      })
    );
  });

  it("returns filesystem_disabled and skips updates when source swap is blocked", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "project-1",
      repoType: "filesystem",
      repoPath: "/safe/repos/project",
      installationId: null,
      githubRepoId: null,
      lastIndexedSha: "sha-1",
    });
    mockAssertFilesystemRepoAllowed.mockRejectedValue(
      new mockFilesystemDisabledError()
    );

    const response = await PATCH(
      makePatchReq({
        repoType: "filesystem",
        repoPath: "/",
      }),
      patchContext
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "filesystem_disabled" });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("persists the resolved filesystem path on source swap", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "project-1",
      repoType: "filesystem",
      repoPath: "/safe/repos/project",
      installationId: null,
      githubRepoId: null,
      lastIndexedSha: "sha-1",
    });
    mockAssertFilesystemRepoAllowed.mockResolvedValue("/safe/repos/project");

    const response = await PATCH(
      makePatchReq({
        repoType: "filesystem",
        repoPath: "/raw/path",
      }),
      patchContext
    );

    expect(response.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          repoType: "filesystem",
          repoPath: "/safe/repos/project",
        }),
      })
    );
  });
});

vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLockStrict: async () => ({ status: "idle" }) }));
