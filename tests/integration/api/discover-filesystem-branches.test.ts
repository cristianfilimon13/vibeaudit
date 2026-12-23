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

import { GET } from "@/app/api/projects/discover/filesystem/branches/route";

const ENV_KEYS = ["FS_PROJECT_ROOT", "ALLOW_FILESYSTEM_PROJECTS", "CLONE_BASE_DIR"] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

let root: string;
let outside: string;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

async function makeGitRepo(path: string) {
  await mkdir(path);
  git(path, "init", "--quiet", "--initial-branch=work");
  await writeFile(join(path, "index.ts"), "export const a = 1;\n");
  git(path, "add", "index.ts");
  git(
    path,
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
  git(path, "branch", "release");
}

beforeEach(async () => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = await mkdtemp(join(tmpdir(), "vibeaudit-fs-branches-root-"));
  outside = await mkdtemp(join(tmpdir(), "vibeaudit-fs-branches-outside-"));
  process.env.FS_PROJECT_ROOT = root;
  process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
  delete process.env.CLONE_BASE_DIR;
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function req(path?: string) {
  const query = path === undefined ? "" : `?path=${encodeURIComponent(path)}`;
  return new NextRequest(`http://localhost/api/projects/discover/filesystem/branches${query}`);
}

async function branches(path?: string) {
  const res = await GET(req(path));
  return { status: res.status, body: await res.json() };
}

describe("GET /api/projects/discover/filesystem/branches", () => {
  it("requires a session", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    expect((await GET(req(join(root, "repo")))).status).toBe(401);
  });

  it("lists the local branches and the checked-out one", async () => {
    await makeGitRepo(join(root, "repo"));

    const { status, body } = await branches(join(root, "repo"));

    expect(status).toBe(200);
    expect(body).toEqual({
      isGitRepo: true,
      branches: ["release", "work"],
      defaultBranch: "work",
    });
  });

  it("has no checked-out branch on a detached HEAD", async () => {
    const repo = join(root, "repo");
    await makeGitRepo(repo);
    git(repo, "checkout", "--quiet", "--detach");

    const { body } = await branches(repo);

    expect(body.branches).toEqual(["release", "work"]);
    expect(body.defaultBranch).toBeNull();
  });

  // [Review] git accepts names like `feature+flag`, the project schemas do
  // not. The wizard must offer only branches a project can be saved with.
  it("offers only branches the project schema accepts", async () => {
    const repo = join(root, "repo");
    await makeGitRepo(repo);
    git(repo, "checkout", "--quiet", "-b", "feature+flag");

    const { status, body } = await branches(repo);

    expect(status).toBe(200);
    expect(body).toEqual({
      isGitRepo: true,
      branches: ["release", "work"],
      defaultBranch: null,
    });
  });

  it("reports a folder without git", async () => {
    await mkdir(join(root, "plain"));

    const { status, body } = await branches(join(root, "plain"));

    expect(status).toBe(200);
    expect(body).toEqual({ isGitRepo: false, branches: [], defaultBranch: null });
  });

  it("requires a path", async () => {
    expect((await branches()).status).toBe(400);
  });

  it("refuses a folder outside FS_PROJECT_ROOT", async () => {
    await makeGitRepo(join(outside, "repo"));

    const { status, body } = await branches(join(outside, "repo"));

    expect(status).toBe(400);
    expect(body.code).toBe("invalid_filesystem_repo_path");
    expect(body.branches).toBeUndefined();
  });

  it("refuses when filesystem projects are off", async () => {
    await makeGitRepo(join(root, "repo"));
    process.env.ALLOW_FILESYSTEM_PROJECTS = "false";

    const { status, body } = await branches(join(root, "repo"));

    expect(status).toBe(403);
    expect(body.code).toBe("filesystem_disabled");
  });
});
