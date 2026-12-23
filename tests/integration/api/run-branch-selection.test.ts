// @vitest-environment node
/**
 * The branch picker of "Run audit": the list it shows and the launch it sends.
 * The filesystem sources are real git repositories. GitHub is stubbed at the
 * `git ls-remote` call, the database at Prisma.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: async () => [{ runNumber: 1 }],
    $transaction(write: (tx: unknown) => unknown) { return write(this); },
    project: {
      findFirst: mockProjectFindFirst,
      findUnique: async () => ({
        createdAt: new Date(),
        monthlyUsdCap: null,
        capOverrideUsd: null,
        capOverrideExpiresAt: null,
      }),
    },
    auditRun: {
      findFirst: async () => null,
      findMany: async () => [],
      create: mockAuditRunCreate,
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    apiUsage: { aggregate: async () => ({ _sum: { costUsd: null } }) },
  },
}));

const mockGetCredential = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/credentials", () => ({ getCredentialForProject: mockGetCredential }));
// The GitHub access check is not under test here: it confirms every project.
vi.mock("@/lib/github/repo-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-access")>()),
  checkProjectGithubAccess: async () => ({ ok: true }),
}));

const mockListRemoteBranches = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-manager")>()),
  listRemoteBranches: mockListRemoteBranches,
}));

const mockQueueAdd = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/audit-queue", () => ({ getAuditQueue: () => ({ add: mockQueueAdd }) }));
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockQueueAdd }),
}));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: mockQueueAdd }),
}));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: mockQueueAdd }),
}));
vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLock: async () => ({ status: "idle" }),
  readAuditOneLockStrict: async () => ({ status: "idle" }),
}));
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: async () => false,
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli", backend: "claude_cli", source: "auto" }),
}));
vi.mock("@/lib/audit/anthropic-key", () => ({
  checkByokKeyPreflight: async () => ({ ok: true }),
}));
vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: async () => ({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  }),
}));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: 10,
    ALLOW_FILESYSTEM_PROJECTS: process.env.ALLOW_FILESYSTEM_PROJECTS === "true",
    FS_PROJECT_ROOT: process.env.FS_PROJECT_ROOT,
  }),
}));
vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: async () => null }));

import { GET } from "@/app/api/projects/[id]/branches/route";
import { POST } from "@/app/api/projects/[id]/runs/route";
import { MissingPatError } from "@/lib/github/errors";
import { log } from "@/lib/logger";

const ENV_KEYS = ["FS_PROJECT_ROOT", "ALLOW_FILESYSTEM_PROJECTS", "CLONE_BASE_DIR"] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

let root: string;
let gitSource: string;
let plainFolder: string;

function git(cwd: string, ...args: string[]) {
  const identity = [
    ["user.name", "Test"],
    ["user.email", "test@example.com"],
    ["commit.gpgsign", "false"],
  ].flatMap(([key, value]) => ["-c", `${key}=${value}`]);
  execFileSync("git", [...identity, ...args], { cwd, stdio: "ignore" });
}

beforeEach(async () => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = await mkdtemp(join(tmpdir(), "vibeaudit-run-branch-"));
  process.env.FS_PROJECT_ROOT = root;
  process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
  delete process.env.CLONE_BASE_DIR;

  // `main` is the main branch, `fix/auth` is checked out.
  gitSource = join(root, "git-source");
  await mkdir(gitSource);
  git(gitSource, "init", "--quiet", "--initial-branch=main");
  await writeFile(join(gitSource, "index.ts"), "export const a = 1;\n");
  git(gitSource, "add", "index.ts");
  git(gitSource, "commit", "--quiet", "-m", "init");
  git(gitSource, "branch", "a-branch");
  git(gitSource, "checkout", "--quiet", "-b", "fix/auth");

  plainFolder = join(root, "plain");
  await mkdir(plainFolder);
  await writeFile(join(plainFolder, "index.ts"), "export const a = 1;\n");

  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-1",
    ...data,
  }));
  useFilesystem(gitSource);
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

function useProject(overrides: object) {
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    branch: "main",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    useByok: false,
    disconnectedAt: null,
    ...overrides,
  });
}

function useFilesystem(repoPath: string) {
  useProject({ repoType: "filesystem", repoPath });
  mockGetCredential.mockResolvedValue({ kind: "fs" });
}

function useGithub(kind: "pat" | "app") {
  useProject({ repoType: `github_${kind}`, repoPath: "https://github.com/acme/widgets" });
  mockGetCredential.mockResolvedValue({ kind, token: "fake-token", installationId: 1 });
  mockListRemoteBranches.mockResolvedValue(["a-branch", "fix/auth", "main"]);
}

const context = { params: Promise.resolve({ id: "p1" }) };

async function branches() {
  const res = await GET(new NextRequest("http://localhost/api/projects/p1/branches"), context);
  return { status: res.status, body: await res.json() };
}

async function launch(body: object) {
  const res = await POST(
    new NextRequest("http://localhost/api/projects/p1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    context
  );
  return { status: res.status, body: await res.json() };
}

const createdRun = () => mockAuditRunCreate.mock.calls[0]?.[0].data;

describe("GET /api/projects/[id]/branches", () => {
  it("requires a session", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    expect((await branches()).status).toBe(401);
  });

  it("is scoped to the user", async () => {
    mockProjectFindFirst.mockResolvedValue(null);

    expect((await branches()).status).toBe(404);
    expect(mockProjectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "p1", userId: "user-1", deletedAt: null } })
    );
    expect(mockGetCredential).not.toHaveBeenCalled();
  });

  it("filesystem git source: main first, the checked-out branch second", async () => {
    expect(await branches()).toEqual({
      status: 200,
      body: {
        branches: ["main", "fix/auth", "a-branch"],
        mainBranch: "main",
        currentBranch: "fix/auth",
      },
    });
  });

  it("the main branch stays in the list when the source does not have it", async () => {
    useProject({ repoType: "filesystem", repoPath: gitSource, branch: "gone" });

    expect((await branches()).body.branches).toEqual(["gone", "fix/auth", "a-branch", "main"]);
  });

  it("offers only names that a launch accepts", async () => {
    git(gitSource, "branch", "feature+flag");

    expect((await branches()).body.branches).not.toContain("feature+flag");
  });

  it("plain folder: no branches", async () => {
    useFilesystem(plainFolder);

    expect(await branches()).toEqual({
      status: 200,
      body: { branches: [], mainBranch: "main", currentBranch: null },
    });
  });

  it.each(["pat", "app"] as const)("GitHub %s: names only, no credential", async (kind) => {
    useGithub(kind);

    const { status, body } = await branches();

    expect(status).toBe(200);
    expect(body).toEqual({
      branches: ["main", "a-branch", "fix/auth"],
      mainBranch: "main",
      currentBranch: null,
    });
    expect(mockListRemoteBranches).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://github.com/acme/widgets", pat: "fake-token" })
    );
  });

  it("a GitHub failure answers a fixed message and keeps git's text in the log", async () => {
    useGithub("pat");
    mockListRemoteBranches.mockRejectedValue(
      new Error("fatal: unable to access 'https://github.com/acme/widgets'")
    );

    const { status, body } = await branches();

    expect(status).toBe(503);
    expect(body.code).toBe("branch_list_failed");
    expect(body.error).not.toContain("fatal");
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        code: "branch_list_failed",
        error: expect.stringContaining("fatal"),
      })
    );
  });

  it.each(["source_disconnected", "installation_suspended"])("409 on %s", async (reason) => {
    useGithub("app");
    mockGetCredential.mockResolvedValue({ kind: "disconnected", reason });

    expect(await branches()).toMatchObject({ status: 409, body: { code: reason } });
  });

  it("409 on an installation of another user, with the fix in the message", async () => {
    useGithub("app");
    mockGetCredential.mockResolvedValue({ kind: "disconnected", reason: "installation_not_owned" });

    expect(await branches()).toMatchObject({
      status: 409,
      body: {
        code: "installation_not_owned",
        error:
          "This project used another user's GitHub App installation. Change its source, then try again.",
      },
    });
  });

  // The credential refuses a repository with the same codes as the access
  // check; each code has its own fixed message here.
  it.each([
    [
      "github_repo_changed",
      "The repository at this GitHub path is not the one this project was created with. Change its source, then try again.",
    ],
    [
      "github_access_lost",
      "GitHub says the GitHub App can no longer read this repository. Check its access on GitHub, then try again.",
    ],
  ])("409 on a %s refusal from the credential, with its fixed message", async (reason, error) => {
    useGithub("app");
    mockGetCredential.mockResolvedValue({ kind: "disconnected", reason });

    expect(await branches()).toMatchObject({ status: 409, body: { code: reason, error } });
    expect(mockListRemoteBranches).not.toHaveBeenCalled();
  });

  it("400 when the GitHub token is missing", async () => {
    useGithub("pat");
    mockGetCredential.mockRejectedValue(new MissingPatError("p1"));

    expect(await branches()).toMatchObject({ status: 400, body: { code: "github_token_missing" } });
  });

  it("refuses a folder outside FS_PROJECT_ROOT without its path", async () => {
    const outside = await mkdtemp(join(tmpdir(), "vibeaudit-run-branch-outside-"));
    useFilesystem(outside);

    const { status, body } = await branches();
    await rm(outside, { recursive: true, force: true });

    expect(status).toBe(400);
    expect(body.code).toBe("invalid_filesystem_repo_path");
    expect(body.error).not.toContain(outside);
  });

  it("403 when filesystem projects are turned off", async () => {
    process.env.ALLOW_FILESYSTEM_PROJECTS = "false";

    expect(await branches()).toMatchObject({ status: 403, body: { code: "filesystem_disabled" } });
  });
});

describe("POST /api/projects/[id]/runs — the branch of the run", () => {
  it("the default launch stores no branch and reads no source", async () => {
    expect((await launch({})).status).toBe(201);

    expect(createdRun()).toMatchObject({ branch: null, offMain: false });
    expect(mockGetCredential).not.toHaveBeenCalled();
  });

  it("filesystem git source: another branch is off main", async () => {
    expect((await launch({ branch: "fix/auth" })).status).toBe(201);

    expect(createdRun()).toMatchObject({ branch: "fix/auth", offMain: true });
  });

  it.each(["pat", "app"] as const)("GitHub %s: another branch is off main", async (kind) => {
    useGithub(kind);

    expect((await launch({ branch: "fix/auth" })).status).toBe(201);
    expect(createdRun()).toMatchObject({ branch: "fix/auth", offMain: true });
  });

  it("the main branch by name is not off main", async () => {
    expect((await launch({ branch: "main" })).status).toBe(201);

    expect(createdRun()).toMatchObject({ branch: "main", offMain: false });
  });

  it("a plain folder ignores the branch", async () => {
    useFilesystem(plainFolder);

    expect((await launch({ branch: "fix/auth" })).status).toBe(201);
    expect(createdRun()).toMatchObject({ branch: null, offMain: false });
  });

  it.each([
    ["filesystem", () => useFilesystem(gitSource)],
    ["GitHub", () => useGithub("pat")],
  ])("%s: a missing branch answers 400 and creates no run", async (_name, arrange) => {
    arrange();

    const { status, body } = await launch({ branch: "nope" });

    expect(status).toBe(400);
    expect(body.code).toBe("branch_not_found");
    expect(body.error).toContain("nope");
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("a source that cannot be read creates no run", async () => {
    useGithub("app");
    mockListRemoteBranches.mockRejectedValue(new Error("network down"));

    expect(await launch({ branch: "fix/auth" })).toMatchObject({
      status: 503,
      body: { code: "branch_list_failed" },
    });
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it("the default launch still works then", async () => {
    useGithub("app");
    mockListRemoteBranches.mockRejectedValue(new Error("network down"));

    expect((await launch({})).status).toBe(201);
  });
});
