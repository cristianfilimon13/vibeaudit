import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// [Bug] A filesystem project was created with branch "main" when its git source
// has no such branch. The run failed later, in PREPARING_CLONE, with
// branch_not_found. The routes must refuse that branch before any row exists.
// The source is a real git repo in a temp dir: the routes read its branches.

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

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    DEFAULT_PROJECT_CAP_USD: 10,
    AUDIT_AUTO_START_ENABLED: false,
    AUDIT_GRAPH_INDEXING_ENABLED: false,
  }),
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

// The root bounds are covered in projects-filesystem-gate.test.ts: here the
// guard returns the path it gets, so the route reads the temp repo. A test
// that needs a refusal overrides one call.
const pathGuard = vi.hoisted(() => {
  class FilesystemDisabledError extends Error {}
  return {
    FilesystemDisabledError,
    assertFilesystemRepoAllowed: vi.fn(async (repoPath: string) => repoPath),
  };
});
vi.mock("@/lib/audit/tools/path-guard", () => ({
  assertFilesystemRepoAllowed: pathGuard.assertFilesystemRepoAllowed,
  FilesystemDisabledError: pathGuard.FilesystemDisabledError,
}));

const mockProjectCreate = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      create: (...args: unknown[]) => mockProjectCreate(...args),
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      findMany: async () => [],
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
    auditRun: { findFirst: async () => null, findMany: async () => [] },
    user: { findUnique: async () => null },
    githubInstallation: { findFirst: async () => null },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

vi.mock("@/lib/slug/retry", () => ({
  withSlugRetry: (fn: () => unknown) => fn(),
}));

vi.mock("@/lib/slug/project-slug", () => ({
  generateProjectSlug: async () => "fs-project",
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({
    engine: "claude_sdk",
    backend: "claude_sdk",
    source: "environment",
  }),
}));

vi.mock("@/lib/audit/anthropic-key", () => ({
  hasAnthropicApiKey: async () => true,
}));

vi.mock("@/lib/github/repo-manager", () => ({
  listRemoteBranches: vi.fn(),
}));

vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: vi.fn() }),
}));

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
import { PATCH } from "@/app/api/projects/[id]/route";

let gitSource: string;
let plainSource: string;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

beforeAll(() => {
  // A git repo with the branches `work` (checked out) and `release`, no `main`.
  gitSource = mkdtempSync(join(tmpdir(), "va-fs-branch-git-"));
  git(gitSource, "init", "--quiet", "--initial-branch=work");
  writeFileSync(join(gitSource, "index.ts"), "export const a = 1;\n");
  git(gitSource, "add", "index.ts");
  git(
    gitSource,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "init"
  );
  git(gitSource, "branch", "release");

  // A folder without git: its copy ignores the branch.
  plainSource = mkdtempSync(join(tmpdir(), "va-fs-branch-plain-"));
  writeFileSync(join(plainSource, "index.ts"), "export const a = 1;\n");
});

afterAll(() => {
  rmSync(gitSource, { recursive: true, force: true });
  rmSync(plainSource, { recursive: true, force: true });
});

const session = { user: { id: "user-1" } };

function makePostReq(body: unknown) {
  return new NextRequest("http://localhost/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makePatchReq(body: unknown) {
  return new NextRequest("http://localhost/api/projects/project-1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const patchContext = { params: Promise.resolve({ id: "project-1" }) };

function existingFsProject(repoPath: string) {
  return {
    id: "project-1",
    userId: "user-1",
    name: "FS project",
    repoType: "filesystem",
    repoPath,
    branch: "work",
    deletedAt: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue(null);
  mockProjectCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "project-1",
    ...data,
  }));
  mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "project-1",
    ...data,
  }));
  mockTransaction.mockImplementation(async (callback: unknown) => {
    if (typeof callback !== "function") return callback;
    return callback({
      project: { create: mockProjectCreate, findMany: async () => [] },
      auditRun: { create: vi.fn(), update: vi.fn(), findMany: async () => [] },
    });
  });
});

describe("POST /api/projects — branch of a filesystem git source", () => {
  it("refuses a branch the git source does not have and creates no project", async () => {
    const response = await POST(
      makePostReq({
        name: "FS project",
        repoType: "filesystem",
        repoPath: gitSource,
        branch: "main",
        autoStartFirstAudit: true,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("branch_not_found");
    expect(body.error).toContain('"main"');
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  // [Review] A detached checkout can have commits and no local branch. The
  // refusal must not claim the repo has no commits.
  it("names missing local branches, not missing commits, on a detached source", async () => {
    const detached = mkdtempSync(join(tmpdir(), "va-fs-branch-detached-"));
    try {
      git(detached, "init", "--quiet", "--initial-branch=work");
      writeFileSync(join(detached, "index.ts"), "export const a = 1;\n");
      git(detached, "add", "index.ts");
      git(
        detached,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "-m",
        "init"
      );
      git(detached, "checkout", "--quiet", "--detach");
      git(detached, "branch", "--quiet", "-D", "work");

      const response = await POST(
        makePostReq({
          name: "FS project",
          repoType: "filesystem",
          repoPath: detached,
          branch: "main",
          autoStartFirstAudit: true,
        })
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe("branch_not_found");
      expect(body.error).not.toContain("no commits");
      expect(body.error).toContain("no local branches");
    } finally {
      rmSync(detached, { recursive: true, force: true });
    }
  });

  it("creates the project on a branch the git source has", async () => {
    const response = await POST(
      makePostReq({
        name: "FS project",
        repoType: "filesystem",
        repoPath: gitSource,
        branch: "release",
      })
    );

    expect(response.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ branch: "release" }),
      })
    );
  });

  it("does not check the branch of a folder without git", async () => {
    const response = await POST(
      makePostReq({
        name: "FS project",
        repoType: "filesystem",
        repoPath: plainSource,
        branch: "main",
      })
    );

    expect(response.status).toBe(201);
  });
});

describe("PATCH /api/projects/[id] — branch of a filesystem git source", () => {
  it("refuses a branch change to a branch the git source does not have", async () => {
    mockProjectFindFirst.mockResolvedValue(existingFsProject(gitSource));

    const response = await PATCH(makePatchReq({ branch: "main" }), patchContext);

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("branch_not_found");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("accepts a branch change to a branch the git source has", async () => {
    mockProjectFindFirst.mockResolvedValue(existingFsProject(gitSource));

    const response = await PATCH(makePatchReq({ branch: "release" }), patchContext);

    expect(response.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ branch: "release" }),
      })
    );
  });

  // [Review] The stored path is checked again before git reads it.
  // FS_PROJECT_ROOT can narrow after the create, and the path can become a
  // symlink to a folder outside the root.
  it("refuses a branch change when the stored path is outside the filesystem root now", async () => {
    mockProjectFindFirst.mockResolvedValue(existingFsProject(gitSource));
    pathGuard.assertFilesystemRepoAllowed.mockRejectedValueOnce(
      new Error("outside FS_PROJECT_ROOT")
    );

    const response = await PATCH(makePatchReq({ branch: "main" }), patchContext);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe("invalid_filesystem_repo_path");
    // No branch name of the source leaks into the answer.
    expect(JSON.stringify(body)).not.toContain("release");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("refuses a branch change when filesystem projects are off", async () => {
    mockProjectFindFirst.mockResolvedValue(existingFsProject(gitSource));
    pathGuard.assertFilesystemRepoAllowed.mockRejectedValueOnce(
      new pathGuard.FilesystemDisabledError()
    );

    const response = await PATCH(makePatchReq({ branch: "release" }), patchContext);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("filesystem_disabled");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("checks the branch on the path the guard resolves, like the create", async () => {
    mockProjectFindFirst.mockResolvedValue(existingFsProject("/stored/link-to-source"));
    pathGuard.assertFilesystemRepoAllowed.mockResolvedValueOnce(gitSource);

    const response = await PATCH(makePatchReq({ branch: "main" }), patchContext);

    expect(pathGuard.assertFilesystemRepoAllowed).toHaveBeenCalledWith("/stored/link-to-source");
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("branch_not_found");
  });

  // The settings form sends every field. A project created before the fix,
  // with a missing branch, must still save a rename.
  it("does not re-check an unchanged branch", async () => {
    mockProjectFindFirst.mockResolvedValue({
      ...existingFsProject(gitSource),
      branch: "main",
    });

    const response = await PATCH(
      makePatchReq({ name: "Renamed", branch: "main" }),
      patchContext
    );

    expect(response.status).toBe(200);
  });
});
