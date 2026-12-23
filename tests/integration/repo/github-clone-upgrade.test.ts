// @vitest-environment node
/**
 * A managed clone made before `core.symlinks=false` holds the committed links
 * as real symlinks. A READY project skips the clone phase, so its old clone
 * stays on disk until a consumer asks for it. The working copy of a filesystem
 * project has the same problem, as a git clone or as a plain copy of a folder:
 * a job that was queued before the upgrade, or that has no run, does not build
 * it again. These cases run every consumer on such a clone or copy, with the
 * real git binary and a local repository as the remote: no network, no
 * database, no model call.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NextRequest } from "next/server";
import * as gitClient from "@/lib/github/git-process";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Passes through to the real file system. A test plants a hook to fail, slow
// down or disturb the copy or the search of a working copy.
const fsHooks = vi.hoisted(() => ({
  beforeAccess: null as null | ((path: string) => Promise<void>),
  beforeCopyFile: null as null | ((from: string) => Promise<void>),
  beforeOpendir: null as null | ((path: string) => Promise<void>),
  beforeRename: null as null | ((from: string, to: string) => Promise<void>),
  beforeStat: null as null | ((path: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const hooked = {
    ...original,
    access: async (...args: Parameters<typeof original.access>) => {
      await fsHooks.beforeAccess?.(String(args[0]));
      return original.access(...args);
    },
    copyFile: async (...args: Parameters<typeof original.copyFile>) => {
      await fsHooks.beforeCopyFile?.(String(args[0]));
      return original.copyFile(...args);
    },
    opendir: async (...args: Parameters<typeof original.opendir>) => {
      await fsHooks.beforeOpendir?.(String(args[0]));
      return original.opendir(...args);
    },
    rename: async (...args: Parameters<typeof original.rename>) => {
      await fsHooks.beforeRename?.(String(args[0]), String(args[1]));
      return original.rename(...args);
    },
    stat: async (...args: Parameters<typeof original.stat>) => {
      await fsHooks.beforeStat?.(String(args[0]));
      return original.stat(...args);
    },
    lstat: async (...args: Parameters<typeof original.lstat>) => {
      await fsHooks.beforeStat?.(String(args[0]));
      return original.lstat(...args);
    },
  };
  return { ...hooked, default: hooked };
});

const logInfo = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock("@/lib/logger", () => ({
  log: {
    info: logInfo,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
    auth: vi.fn(),
  },
}));

const db = vi.hoisted(() => {
  const model = () => ({
    count: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    aggregate: vi.fn(),
  });
  return {
    project: model(),
    auditRun: model(),
    auditPrompt: model(),
    auditResult: model(),
    finding: model(),
    acceptedRisk: model(),
    apiUsage: model(),
    graphIndexRun: model(),
    user: model(),
    $transaction: vi.fn(),
  };
});
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const mockGetCredentialForProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: (...a: unknown[]) => mockGetCredentialForProject(...a),
}));

// The jobs run through the processor each worker hands to BullMQ.
const processors = vi.hoisted(() => new Map<string, (job: unknown) => Promise<void>>());
vi.mock("bullmq", () => ({
  Queue: vi.fn(),
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    name: string,
    processor: (job: unknown) => Promise<void>
  ) {
    processors.set(name, processor);
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    scan: vi.fn().mockResolvedValue(["0", []]),
  }),
}));
const queueAdd = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/audit-queue", () => ({ getAuditQueue: () => ({ add: queueAdd }) }));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: vi.fn(),
}));

// The watcher owns a database poller: the tests hold its signal.
const cancellation = vi.hoisted(() => ({ controller: new AbortController() }));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: async () => ({ signal: cancellation.controller.signal, stop: () => {} }),
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/api/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/helpers")>()),
  getAuthSession: async () => ({ user: { id: "user-1", role: "ADMIN", isSuperAdmin: true } }),
}));
vi.mock("@/lib/rate-limit", () => ({
  redisRateLimit: async () => ({ limited: false, retryAfterMs: 0 }),
}));
vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
vi.mock("@/lib/github/repo-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-access")>()),
  checkProjectGithubAccess: async () => ({ ok: true }),
}));
vi.mock("@/lib/audit/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/backend")>()),
  resolveAuditBackend: async () => ({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "auto",
  }),
}));

// The code that opens the files of the clone. Each stand-in looks at the clone
// the moment it is handed over.
const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/graph/repo-size", () => ({
  getRepoSizeBytes: async (path: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    read("repo size", path);
    return 0;
  },
}));
vi.mock("@/lib/audit/graph/indexer", () => ({
  indexRepo: async (_projectId: string, path: string) => {
    read("graph index", path);
    return { indexedSha: "sha", durationMs: 1, summary: {} };
  },
}));
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: async () => false,
  generateProjectPrompts: async (_projectId: string, path: string) => {
    read("project prompts", path);
    return { succeeded: 1, failed: 0, errors: {} };
  },
  generateSinglePrompt: async (_projectId: string, path: string) => {
    read("single prompt", path);
  },
}));
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: async (_projectId: string, path: string) => {
    read("phase detection", path);
    return { phases: [] };
  },
}));
vi.mock("@/lib/audit/refinement/pipeline", () => ({
  runPipeline: async (_rules: unknown, context: { repoPath: string }) => {
    read("refinement", context.repoPath);
    return { context, outcomes: [] };
  },
}));
const persistRefinement = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement/persistence", () => ({ persistRefinement }));
vi.mock("@/lib/audit/lineage/match-semantic", () => ({
  matchSemantic: async (fresh: unknown[], previous: unknown[], ctx: { repoPath: string }) => {
    if (fresh.length && previous.length) read("semantic match", ctx.repoPath);
    return { matches: [], droppedDueToBudget: 0, unmatchedDueToCallCap: 0, costUsd: "0" };
  },
}));
vi.mock("@/lib/audit/rescan", () => ({
  rescanFindings: async (findings: unknown[], path: string) => {
    if (findings.length) read("rescan", path);
    return { results: [], droppedDueToBudget: 0, droppedDueToCallCap: 0, costUsd: "0" };
  },
}));
const STOP_AFTER_READ = "stopped by the test after the first read";
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: async ({ repoPath }: { repoPath: string }) => {
    read("static analyzers", repoPath);
    throw new Error(STOP_AFTER_READ);
  },
  renderStaticAnalyzerEvidence: () => "",
  findingsForDomain: () => [],
  persistStaticFindingsForResult: async () => 0,
}));

import { POST as detectPhases } from "@/app/api/projects/[id]/detect-phases/route";
import { POST as generateOne } from "@/app/api/projects/[id]/prompt-configs/generate-one/route";
import { derivePhase } from "@/lib/audit/derive-phase";
import { reconcileCrossRun } from "@/lib/audit/lineage/reconcile";
import { refineAuditRun } from "@/lib/audit/refinement";
import { runAudit } from "@/lib/audit/runner";
import { CloneRebuildError, ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { CloneMissingError, SourceDisconnectedError } from "@/lib/github/errors";
import { ensureCloneOnBranch, fetchLatestForProject } from "@/lib/github/fetch-project";
import { cloneRepo, resolveLocalPath } from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";
import { getGithubCloneDir } from "@/lib/repo/base-dir";
import {
  ensureFsWorkingCopy,
  getFsWorkingCopyPath,
  materializeFsWorkingCopy,
} from "@/lib/repo/fs-working-copy";
import { sweepCloneDirs } from "@/lib/retention/technical";
import * as projectSchema from "@/lib/schemas/project";
import { processGraphIndexJob } from "@/lib/queue/graph-index-worker";
import {
  startPromptGenerationWorker,
  stopPromptGenerationWorker,
} from "@/lib/queue/prompt-generation-worker";

import { scrubProcessEnv } from "../../scrubbed-env";

const TOKEN = "ghp_TEST";
const HOST_FILE = "/etc/hosts";
const LINK = "linked.txt";
const NESTED_LINK = join("src", "nested-link.txt");

let restoreEnv: () => Promise<void>;
let root: string;
let cloneBase: string;
let work: string;
let remoteUrl: string;
let projectSeq = 0;

function git(cwd: string, ...args: string[]): string {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** One more commit on `branch` of the remote. Returns its sha. */
async function commitToRemote(branch: string, file: string): Promise<string> {
  git(work, "checkout", "-q", "-B", branch);
  await writeFile(join(work, file), `${file}\n`);
  git(work, "add", file);
  git(work, "commit", "-q", "-m", file);
  git(work, "push", "-q", "--force", "origin", branch);
  const sha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-q", "main");
  return sha;
}

type OldClone = {
  dir: string;
  /** `null` for the copy of a folder without git. */
  sha: string | null;
  project: ReturnType<typeof projectRow>;
};

function projectRow(id: string, repoType: "github_pat" | "filesystem", repoPath: string) {
  return {
    id,
    name: "Project",
    userId: "user-1",
    repoType,
    repoPath,
    branch: "main",
    useByok: false,
    autoStartFirstAudit: false,
    lastIndexedSha: null as string | null,
  };
}

/** A READY GitHub project, with the clone an older release made for it. */
function projectWithOldClone(branch = "main") {
  projectSeq += 1;
  const id = `project-${projectSeq}`;
  const dir = getGithubCloneDir(id);
  git(cloneBase, "clone", "-q", "--depth=1", "--single-branch", "--branch", branch, remoteUrl, dir);
  return {
    dir,
    sha: git(dir, "rev-parse", "HEAD"),
    project: projectRow(id, "github_pat", remoteUrl),
  };
}

const FS_KINDS = ["git", "folder"] as const;

/**
 * A filesystem project, with the working copy an older release made of its
 * source. The source then moved on: it has files that the copy does not have.
 */
async function projectWithOldFsCopy(kind: (typeof FS_KINDS)[number]): Promise<OldClone> {
  projectSeq += 1;
  const id = `project-${projectSeq}`;
  const source = join(root, `source-${projectSeq}`);
  await mkdir(join(source, "src"), { recursive: true });
  await writeFile(join(source, "README.md"), "hello\n");
  await writeFile(join(source, "src", "a.ts"), "export const a = 1;\n");
  await symlink(HOST_FILE, join(source, LINK));
  await symlink(HOST_FILE, join(source, NESTED_LINK));

  const dir = getFsWorkingCopyPath(id);
  await mkdir(dirname(dir), { recursive: true });
  if (kind === "git") {
    git(source, "init", "-q", "-b", "main");
    git(source, "commit", "-q", "--allow-empty", "-m", "first");
    commitAll(source, "second");
    git(root, "clone", "-q", "--no-hardlinks", "--single-branch", "--branch", "main", source, dir);
  } else {
    await cp(source, dir, { recursive: true, verbatimSymlinks: true });
  }
  const sha = headOf(dir);

  await writeFile(join(source, "README.md"), "changed in the source\n");
  await writeFile(join(source, "later.ts"), "export {};\n");
  if (kind === "git") commitAll(source, "later");
  return { dir, sha, project: projectRow(id, "filesystem", source) };
}

function commitAll(repo: string, message: string): void {
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", message);
}

/** The commit of a clone or copy, `null` for the copy of a folder without git. */
function headOf(dir: string): string | null {
  return existsSync(join(dir, ".git")) ? git(dir, "rev-parse", "HEAD") : null;
}

/** The copy has the files that the older release gave it, with each link as text. */
function expectSameSnapshot({ dir, sha }: OldClone): void {
  expect(execFileSync("find", [dir, "-type", "l"], { encoding: "utf8" })).toBe("");
  expect(readFileSync(join(dir, LINK), "utf8")).toBe(HOST_FILE);
  expect(readFileSync(join(dir, NESTED_LINK), "utf8")).toBe(HOST_FILE);
  expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("hello\n");
  expect(readFileSync(join(dir, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
  expect(existsSync(join(dir, "later.ts"))).toBe(false);
  expect(headOf(dir)).toBe(sha);
}

/** What a reader finds in the clone: a symlink, or a file with the link's text. */
function linkState(dir: string, link = LINK): string {
  const path = join(dir, link);
  return lstatSync(path).isSymbolicLink() ? "symlink" : readFileSync(path, "utf8");
}

function originOf(dir: string): string {
  return git(dir, "config", "--get", "remote.origin.url");
}

function branchOf(dir: string): string {
  return git(dir, "symbolic-ref", "HEAD");
}

async function gitDirId(dir: string): Promise<number> {
  return (await stat(join(dir, ".git"))).ino;
}

/** The clone keeps its HEAD, but git can no longer read the commit. */
async function breakObjects(dir: string): Promise<void> {
  await rm(join(dir, ".git", "objects"), { recursive: true, force: true });
  await mkdir(join(dir, ".git", "objects"));
}

/** Makes every rebuild of the clone or copy fail. */
async function breakRebuild({ dir, sha }: OldClone): Promise<void> {
  if (sha) return breakObjects(dir);
  fsHooks.beforeCopyFile = async () => {
    throw new Error("the test stops the copy");
  };
}

async function leftovers(projectId: string, parent = cloneBase): Promise<string[]> {
  return (await readdir(parent)).filter((name) => name.startsWith(`.${projectId}.`));
}

beforeAll(async () => {
  restoreEnv = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "vibeaudit-clone-upgrade-"));
  cloneBase = join(root, "clones");
  await mkdir(cloneBase);
  process.env.CLONE_BASE_DIR = cloneBase;
  process.env.AUDIT_GRAPH_INDEXING_ENABLED = "false";
  // The sources of the filesystem projects live under `root`.
  process.env.FS_PROJECT_ROOT = root;
  process.env.ALLOW_FILESYSTEM_PROJECTS = "true";

  const bare = join(root, "origin.git");
  remoteUrl = `file://${bare}`;
  work = join(root, "work");
  await mkdir(work);
  git(work, "init", "-q", "-b", "main");
  await writeFile(join(work, "README.md"), "hello\n");
  await symlink(HOST_FILE, join(work, LINK));
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "initial");
  git(root, "clone", "-q", "--bare", work, bare);
  git(work, "remote", "add", "origin", remoteUrl);
  await commitToRemote("feature/login", "login.txt");
});

afterAll(async () => {
  await stopPromptGenerationWorker();
  await rm(root, { recursive: true, force: true });
  await restoreEnv();
});

beforeEach(() => {
  vi.clearAllMocks();
  fsHooks.beforeAccess = null;
  fsHooks.beforeCopyFile = null;
  fsHooks.beforeOpendir = null;
  fsHooks.beforeRename = null;
  fsHooks.beforeStat = null;
  cancellation.controller = new AbortController();
  mockGetCredentialForProject.mockResolvedValue({ kind: "pat", token: TOKEN });
  for (const model of Object.values(db)) {
    if (typeof model === "function") continue;
    model.findFirst.mockResolvedValue(null);
    model.findUnique.mockResolvedValue(null);
    model.findMany.mockResolvedValue([]);
    model.create.mockResolvedValue({ id: "row-1" });
    model.update.mockResolvedValue({});
    model.updateMany.mockResolvedValue({ count: 1 });
  }
  db.$transaction.mockResolvedValue({ resolvedCount: 0, carriedCount: 0, newCount: 0 });
});

describe("the first fetch of an old clone", () => {
  it.each(["fetch", "branch switch", "fresh audit"])("walks a safe clone once for a %s", async (operation) => {
    const { project, dir } = projectWithOldClone();
    await ensureSafeClone(project);
    let walks = 0;
    fsHooks.beforeOpendir = async (path) => {
      if (path === dir) walks++;
    };
    if (operation === "fetch") {
      await fetchLatestForProject(project, "main", {});
    } else if (operation === "branch switch") {
      await ensureCloneOnBranch(project, "feature/login", {});
      expect(branchOf(dir)).toBe("refs/heads/feature/login");
    } else {
      await expect(startRun({ project, sha: null }, false)).rejects.toThrow(STOP_AFTER_READ);
    }
    expect(mockGetCredentialForProject).toHaveBeenCalledOnce();
    expect(walks).toBe(1);
  });

  it("refuses a stale GitHub source when credentials now belong to a filesystem project", async () => {
    const clone = projectWithOldClone();
    mockGetCredentialForProject.mockResolvedValue({ kind: "fs" });
    await expect(startRun(clone, false)).rejects.toBeInstanceOf(SourceDisconnectedError);
    expect(read).not.toHaveBeenCalled();
  });

  it("cancels a fresh audit when the run stops during credential lookup", async () => {
    const clone = projectWithOldClone();
    const controller = new AbortController();
    const reason = new Error("runner canceled");
    mockGetCredentialForProject.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { kind: "pat", token: TOKEN };
    });
    await expect(startRun(clone, false, controller.signal)).rejects.toBe(reason);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { repoStatus: "READY" as const, graph: false },
    { repoStatus: "READY" as const, graph: true },
    { repoStatus: "READY_NO_GRAPH" as const, graph: true },
  ])(
    "rebuilds it for a $repoStatus project that skips the clone phase (graph: $graph)",
    async ({ repoStatus, graph }) => {
      const { project, dir, sha } = projectWithOldClone();
      expect(linkState(dir)).toBe("symlink");
      const phase = await derivePhase({ ...project, repoStatus, lastIndexedSha: sha }, graph);
      expect(phase.status).toBe("PENDING");

      await fetchLatestForProject(project, "main", {});

      expect(linkState(dir)).toBe(HOST_FILE);
      expect(git(dir, "rev-parse", "HEAD")).toBe(sha);
      expect(git(dir, "config", "--get", "core.symlinks")).toBe("false");
      expect(await leftovers(project.id)).toEqual([]);
    }
  );

  it("keeps the rebuilt clone for the next fetch", async () => {
    const { project, dir } = projectWithOldClone();
    await fetchLatestForProject(project, "main", {});
    const rebuilt = await gitDirId(dir);

    await fetchLatestForProject(project, "main", {});

    expect(await gitDirId(dir)).toBe(rebuilt);
  });

  it("brings the branch the caller asked for", async () => {
    const { project, dir } = projectWithOldClone();

    await fetchLatestForProject(project, "feature/login", {});

    expect(branchOf(dir)).toBe("refs/heads/feature/login");
    expect(readFileSync(join(dir, "login.txt"), "utf8")).toBe("login.txt\n");
    expect(linkState(dir)).toBe(HOST_FILE);
  });

  it("leaves the old clone alone when the source is disconnected", async () => {
    const { project, dir } = projectWithOldClone();
    const before = await gitDirId(dir);
    mockGetCredentialForProject.mockResolvedValue({
      kind: "disconnected",
      reason: "source_disconnected",
    });

    await expect(fetchLatestForProject(project, "main", {})).rejects.toBeInstanceOf(
      SourceDisconnectedError
    );

    expect(await gitDirId(dir)).toBe(before);
  });

  it("still reports a project without a clone as a missing clone", async () => {
    const { project, dir } = projectWithOldClone();
    await rm(dir, { recursive: true });

    await expect(fetchLatestForProject(project, "main", {})).rejects.toBeInstanceOf(
      CloneMissingError
    );
  });
});

describe("an old clone that is already on the branch of the run", () => {
  it("is rebuilt at the same commit, without the remote", async () => {
    const { project, dir, sha } = projectWithOldClone("feature/login");
    const repoPath = "https://github.com/acme/widgets.git";
    git(dir, "remote", "set-url", "origin", `https://x-access-token:${TOKEN}@github.com/acme/w.git`);

    await ensureCloneOnBranch({ ...project, repoPath }, "feature/login", {});

    expect(linkState(dir)).toBe(HOST_FILE);
    expect(git(dir, "rev-parse", "HEAD")).toBe(sha);
    expect(branchOf(dir)).toBe("refs/heads/feature/login");
    expect(originOf(dir)).toBe(repoPath);
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
  });
});

it("leaves a prompt job's branch unchanged when canceled during a branch fetch", async () => {
  const { project, dir } = projectWithOldClone("feature/login");
  db.project.findFirst.mockResolvedValue(project);
  db.auditRun.findUnique.mockResolvedValue({ status: "PREPARING_PROMPTS", branch: "main" });
  startPromptGenerationWorker();
  logInfo.mockImplementation((message) => {
    if (message === "[RepoManager] Fetching latest") cancellation.controller.abort();
  });
  try {
    await processors.get("prompt-generation")?.({
      data: { projectId: project.id, auditRunId: "run-1" },
      updateProgress: async () => {},
    });
    expect(cancellation.controller.signal.aborted).toBe(true);
    expect(branchOf(dir)).toBe("refs/heads/feature/login");
    expect(read).not.toHaveBeenCalled();
  } finally {
    logInfo.mockReset();
  }
});

describe("a Git template in the isolated test HOME", () => {
  async function withUnsafeTemplate(kind: "link" | "config", run: () => Promise<void>) {
    const template = await mkdtemp(join(root, "template-"));
    if (kind === "link") {
      await symlink(HOST_FILE, join(template, "stray"));
    } else {
      await writeFile(join(template, "config"), "[extensions]\nworktreeConfig = true\n");
      await writeFile(join(template, "config.worktree"), "[core]\nsymlinks = true\n");
    }
    const home = process.env.HOME!;
    process.env.HOME = await mkdtemp(join(root, "template-home-"));
    try {
      await writeFile(join(process.env.HOME, ".gitconfig"), `[init]\ntemplateDir = ${template}\n`);
      await run();
    } finally {
      process.env.HOME = home;
    }
  }

  it.each(["link", "config"] as const)("refuses a rebuild with a template that introduces a bad %s", async (kind) => {
    const { project, dir } = projectWithOldClone();
    await withUnsafeTemplate(kind, async () => {
      await expect(ensureSafeClone(project)).rejects.toBeInstanceOf(CloneRebuildError);
    });
    expect(linkState(dir)).toBe("symlink");
    expect(await leftovers(project.id)).toEqual([]);
  });

  it("refuses a new filesystem checkout with a template link before replacing the old copy", async () => {
    const { project, dir, sha } = await projectWithOldFsCopy("git");
    await withUnsafeTemplate("link", async () => {
      await expect(materializeFsWorkingCopy({
        projectId: project.id,
        sourcePath: project.repoPath,
        branch: project.branch,
      })).rejects.toMatchObject({ code: "copy_failed" });
    });
    expect(headOf(dir)).toBe(sha);
    expect(await leftovers(project.id, dirname(dir))).toEqual([]);
  });

  it("refuses a new GitHub checkout with a template link", async () => {
    const { project, dir } = projectWithOldClone();
    await withUnsafeTemplate("link", async () => {
      await expect(cloneRepo({
        projectId: project.id,
        url: project.repoPath,
        branch: project.branch,
        pat: TOKEN,
      })).rejects.toThrow(/symlink/);
    });
    expect(existsSync(dir)).toBe(false);
  });
});

describe("ensureSafeClone", () => {
  it("keeps the local main branch after a feature re-check", async () => {
    const { project, dir, sha } = projectWithOldClone();
    git(dir, "fetch", "-q", "origin", "--depth=1", "feature/login");
    git(dir, "checkout", "-q", "-B", "feature/login", "FETCH_HEAD");
    const featureSha = headOf(dir);
    await ensureSafeClone(project);
    expect(branchOf(dir)).toBe("refs/heads/feature/login");
    expect(headOf(dir)).toBe(featureSha);
    expect(git(dir, "rev-parse", "--verify", "refs/heads/main")).toBe(sha);
    git(dir, "checkout", "-q", "main");
    expect(headOf(dir)).toBe(sha);
    expect(linkState(dir)).toBe(HOST_FILE);
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
  });

  it("does not replace a newer checkout installed after the last safety check", async () => {
    const { project, dir } = projectWithOldClone();
    let winner: number | undefined;
    fsHooks.beforeRename = async (from) => {
      if (from !== dir) return;
      fsHooks.beforeRename = null;
      await fetchLatestForProject(project, "feature/login", {});
      winner = await gitDirId(dir);
    };
    await ensureSafeClone(project);
    expect(branchOf(dir)).toBe("refs/heads/feature/login");
    expect(await gitDirId(dir)).toBe(winner);
    expect(await leftovers(project.id)).toEqual([]);
  });

  it.each(["github", "folder"] as const)("retention cannot revive an expired %s snapshot", async (kind) => {
    for (const installed of [true, false]) {
      const { project, dir } = kind === "github" ? projectWithOldClone() : await projectWithOldFsCopy(kind);
      const backup = join(dirname(dir), `.${project.id}.tmp-crashed.old`);
      const unfinished = join(dirname(dir), `.${project.id}.tmp-interrupted`);
      await mkdir(unfinished);
      const other = join(dirname(dir), `.${project.id}-other.tmp-crashed.old`);
      await mkdir(other);
      await rename(dir, backup);
      if (installed) await mkdir(dir);
      db.project.count.mockResolvedValueOnce(1);
      db.project.findMany.mockResolvedValueOnce([project]);
      db.project.findFirst.mockResolvedValueOnce({ repoType: project.repoType, deletedAt: null });
      expect(await sweepCloneDirs(new Date())).toBe(installed ? 1 : 0);
      expect(existsSync(unfinished)).toBe(false);
      await ensureSafeClone(project);
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(backup)).toBe(false);
      expect(existsSync(other)).toBe(true);
    }
  });

  it("uses the shared GitHub classification for the copy", async () => {
    const { project, dir } = await projectWithOldFsCopy("folder");
    const classify = vi.spyOn(projectSchema, "isGithubRepoType").mockReturnValue(false);
    try {
      // Emulate a source type that the shared classifier treats as a local copy.
      const clone = { dir, sha: null, project: { ...project, repoType: "github_pat" as const } };
      await ensureSafeClone(clone.project);
      expect(resolveLocalPath(clone.project)).toBe(dir);
      expectSameSnapshot(clone);
    } finally {
      classify.mockRestore();
    }
  });

  it.each(["github", "git"] as const)("rebuilds a configured %s copy with a stray link", async (kind) => {
    const { project, dir, sha } = kind === "git"
      ? await projectWithOldFsCopy("git")
      : projectWithOldClone();
    await ensureSafeClone(project);
    await mkdir(join(dir, "strays"));
    await symlink(HOST_FILE, join(dir, "strays", "untracked-link"));

    await ensureSafeClone(project);

    expect(existsSync(join(dir, "strays"))).toBe(false);
    expect(linkState(dir)).toBe(HOST_FILE);
    expect(headOf(dir)).toBe(sha);
  });

  it.each(["github", "git"] as const)("cancels the %s config probe even when git returns success", async (kind) => {
    const { project } = kind === "git" ? await projectWithOldFsCopy("git") : projectWithOldClone();
    await ensureSafeClone(project);
    const controller = new AbortController();
    const reason = new Error("canceled while checking config");
    const git = vi.spyOn(gitClient, "readGitInGroup").mockImplementationOnce(async () => {
      controller.abort(reason);
      return "false\n";
    });
    try {
      await expect(ensureSafeClone(project, controller.signal)).rejects.toBe(reason);
      expect(git.mock.calls[0]).toContainEqual(
        expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) })
      );
    } finally {
      git.mockRestore();
    }
    await expect(ensureSafeClone(project, controller.signal)).rejects.toBe(reason);
  });

  it("rejects a successful config read after the deadline", async () => {
    const { project } = projectWithOldClone();
    await ensureSafeClone(project);
    const git = vi.spyOn(gitClient, "readGitInGroup").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 75));
      return "false\n";
    });
    try {
      await expect(ensureSafeClone(project, undefined, { deadlineMs: 30 })).rejects.toBeInstanceOf(
        CloneRebuildError
      );
    } finally {
      git.mockRestore();
    }
  });

  it("maps an inaccessible parent to a public clone failure, preserving cancellation", async () => {
    const { project } = projectWithOldClone();
    const invalid = join(root, "invalid-parent");
    await writeFile(invalid, "not a directory");
    process.env.CLONE_BASE_DIR = invalid;
    try {
      await expect(ensureSafeClone(project)).rejects.toMatchObject({
        code: "clone_rebuild_failed",
        message: expect.not.stringContaining(root),
        cause: expect.objectContaining({ code: "ENOTDIR" }),
      });
      const reason = new Error("canceled");
      await expect(ensureSafeClone(project, AbortSignal.abort(reason))).rejects.toBe(reason);
    } finally {
      process.env.CLONE_BASE_DIR = cloneBase;
    }
  });

  it("keeps the original failure when even the recovery probe fails", async () => {
    const { project, dir } = await projectWithOldFsCopy("folder");
    const reason = new Error("copy stopped");
    fsHooks.beforeCopyFile = async () => {
      fsHooks.beforeStat = async (path) => {
        if (path === dir) throw Object.assign(new Error("denied"), { code: "EACCES" });
      };
      throw reason;
    };
    await expect(ensureSafeClone(project)).rejects.toMatchObject({
      code: "clone_rebuild_failed",
      message: expect.not.stringContaining(root),
      cause: reason,
    });
  });

  it("does not recover a backup which is itself a symlink", async () => {
    const { project, dir } = projectWithOldClone();
    const old = join(cloneBase, `.${project.id}.tmp-crash.old`);
    const held = join(root, "held");
    await rename(dir, held);
    await symlink(held, old);
    await expect(ensureSafeClone(project)).rejects.toBeInstanceOf(CloneRebuildError);
    expect(existsSync(dir)).toBe(false);
    expect(linkState(held)).toBe("symlink");
  });

  it("rolls back a swap canceled between renames", async () => {
    const { project, dir } = projectWithOldClone();
    const controller = new AbortController();
    const reason = new Error("run canceled");
    fsHooks.beforeRename = async (from) => {
      if (from === dir) controller.abort(reason);
    };
    await expect(ensureSafeClone(project, controller.signal)).rejects.toBe(reason);
    expect(linkState(dir)).toBe("symlink");
    expect(await leftovers(project.id)).toEqual([]);
  });

  it("waits for the second rename when another reader arrives during a swap", async () => {
    const { project, dir } = projectWithOldClone();
    let reader: Promise<string> | undefined;
    fsHooks.beforeRename = async (_from, to) => {
      if (to !== dir) return;
      fsHooks.beforeRename = null;
      reader = ensureSafeClone(project).then(() => existsSync(dir) ? linkState(dir) : "missing");
      await new Promise((resolve) => setTimeout(resolve, 15));
    };
    await ensureSafeClone(project);
    expect(await reader).toBe(HOST_FILE);
    expect(await leftovers(project.id)).toEqual([]);
  });

  it("finishes installing if a slow swap's backup has already been restored", async () => {
    const clone = await projectWithOldFsCopy("folder");
    fsHooks.beforeRename = async (from, to) => {
      if (to !== clone.dir) return;
      fsHooks.beforeRename = null;
      // Another process rolled back what looked like an interrupted swap.
      await rename(`${from}.old`, to);
    };
    await ensureSafeClone(clone.project);
    expectSameSnapshot(clone);
    expect(await leftovers(clone.project.id, dirname(clone.dir))).toEqual([]);
  });

  it("recovers the old clone after a crash between renames", async () => {
    const { project, dir, sha } = projectWithOldClone();
    const old = join(cloneBase, `.${project.id}.tmp-crash.old`);
    await rename(dir, old);
    await Promise.all([ensureSafeClone(project), ensureSafeClone(project)]);
    expect(headOf(dir)).toBe(sha);
    expect(linkState(dir)).toBe(HOST_FILE);
    expect(await leftovers(project.id)).toEqual([]);
  });

  it("recovers a filesystem snapshot before a route can refresh it from a changed source", async () => {
    const clone = await projectWithOldFsCopy("folder");
    const { project, dir } = clone;
    await rename(dir, join(dirname(dir), `.${project.id}.tmp-crash.old`));
    await ensureFsWorkingCopy({ projectId: project.id, sourcePath: project.repoPath, branch: "main" });
    expectSameSnapshot(clone);
  });

  it("cleans up stale rebuilds on a safe clone without touching a live rebuild", async () => {
    const { project, dir } = projectWithOldClone();
    await ensureSafeClone(project);
    const installed = await gitDirId(dir);
    const stale = join(cloneBase, `.${project.id}.tmp-dead.old`);
    const live = `.${project.id}.tmp-live`;
    await mkdir(stale);
    await mkdir(join(cloneBase, live));
    await utimes(stale, 0, 0);
    await ensureSafeClone(project);
    expect(await leftovers(project.id)).toEqual([live]);
    expect(await gitDirId(dir)).toBe(installed);
  });

  it("leaves a safe clone and a missing clone alone", async () => {
    const { project, dir } = projectWithOldClone();
    const old = await gitDirId(dir);

    await ensureSafeClone(project);
    const rebuilt = await gitDirId(dir);
    expect(rebuilt).not.toBe(old);

    await ensureSafeClone(project);
    expect(await gitDirId(dir)).toBe(rebuilt);

    await rm(dir, { recursive: true });
    await ensureSafeClone(project);
    await expect(access(dir)).rejects.toThrow(/ENOENT/);
  });

  it("carries over nothing but the commit", async () => {
    const { project, dir } = projectWithOldClone();
    await writeFile(join(dir, "README.md"), "changed on disk\n");
    await symlink(HOST_FILE, join(dir, "untracked-link"));
    git(dir, "config", "core.hooksPath", "/tmp/hooks");

    await ensureSafeClone(project);

    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("hello\n");
    expect(git(dir, "config", "--default", "none", "--get", "core.hooksPath")).toBe("none");
  });

  it("keeps the commit of a clone with a detached HEAD", async () => {
    const { project, dir, sha } = projectWithOldClone();
    git(dir, "checkout", "-q", "--detach");

    await ensureSafeClone(project);

    expect(git(dir, "rev-parse", "HEAD")).toBe(sha);
    expect(linkState(dir)).toBe(HOST_FILE);
  });

  it("gives two callers at the same time one safe clone", async () => {
    const { project, dir, sha } = projectWithOldClone();

    await Promise.all([ensureSafeClone(project), ensureSafeClone(project)]);

    expect(linkState(dir)).toBe(HOST_FILE);
    expect(git(dir, "rev-parse", "HEAD")).toBe(sha);
    expect(await leftovers(project.id)).toEqual([]);
  });

  it("refuses the old clone when the rebuild passes its deadline", async () => {
    const { project, dir } = projectWithOldClone();
    const before = await gitDirId(dir);

    await expect(ensureSafeClone(project, undefined, { deadlineMs: 1 })).rejects.toBeInstanceOf(
      CloneRebuildError
    );

    expect(await gitDirId(dir)).toBe(before);
    expect(await leftovers(project.id)).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      "[SafeClone] Rebuild failed",
      expect.objectContaining({ error: expect.stringContaining("deadline") })
    );

    // The next use tries again.
    await ensureSafeClone(project);
    expect(linkState(dir)).toBe(HOST_FILE);
  });

  it("stops with the reason of the caller when the caller cancels", async () => {
    const { project, dir } = projectWithOldClone();
    const before = await gitDirId(dir);
    const controller = new AbortController();
    const reason = new Error("run canceled");
    logInfo.mockImplementationOnce(() => controller.abort(reason));

    await expect(ensureSafeClone(project, controller.signal)).rejects.toBe(reason);

    expect(await gitDirId(dir)).toBe(before);
    expect(await leftovers(project.id)).toEqual([]);
  });

  it("removes what a dead rebuild left behind, and only that", async () => {
    const { project, dir } = projectWithOldClone();
    const names = [`.${project.id}.tmp-dead`, `.${project.id}.tmp-dead.old`];
    const live = `.${project.id}.tmp-live`;
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    for (const name of [...names, live]) await mkdir(join(cloneBase, name));
    for (const name of names) await utimes(join(cloneBase, name), hourAgo, hourAgo);

    await ensureSafeClone(project);

    expect(linkState(dir)).toBe(HOST_FILE);
    expect(await leftovers(project.id)).toEqual([live]);
  });
});

describe.each(FS_KINDS)("ensureSafeClone — a filesystem working copy (%s source)", (kind) => {
  const inode = async (dir: string) => (await stat(dir)).ino;

  it("builds it again from the copy itself, and leaves the new one alone", async () => {
    const clone = await projectWithOldFsCopy(kind);
    const { project, dir } = clone;
    const old = await inode(dir);

    await ensureSafeClone(project);

    expectSameSnapshot(clone);
    const rebuilt = await inode(dir);
    expect(rebuilt).not.toBe(old);

    await ensureSafeClone(project);
    expect(await inode(dir)).toBe(rebuilt);
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
  });

  it("leaves a project without a copy alone", async () => {
    const { project, dir } = await projectWithOldFsCopy(kind);
    await rm(dir, { recursive: true });

    await ensureSafeClone(project);

    expect(existsSync(dir)).toBe(false);
  });

  it("gives two callers at the same time one safe copy", async () => {
    const clone = await projectWithOldFsCopy(kind);

    await Promise.all([ensureSafeClone(clone.project), ensureSafeClone(clone.project)]);

    expectSameSnapshot(clone);
    expect(await leftovers(clone.project.id, dirname(clone.dir))).toEqual([]);
  });

  it("refuses the old copy when the rebuild passes its deadline", async () => {
    const clone = await projectWithOldFsCopy(kind);
    const { project, dir } = clone;

    await expect(ensureSafeClone(project, undefined, { deadlineMs: 1 })).rejects.toBeInstanceOf(
      CloneRebuildError
    );

    expect(linkState(dir)).toBe("symlink");
    expect(await leftovers(project.id, dirname(dir))).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      "[SafeClone] Rebuild failed",
      expect.objectContaining({ error: expect.stringContaining("deadline") })
    );

    // The next use tries again.
    await ensureSafeClone(project);
    expectSameSnapshot(clone);
  });

  it("stops with the reason of the caller when the caller cancels", async () => {
    const { project, dir } = await projectWithOldFsCopy(kind);
    const controller = new AbortController();
    const reason = new Error("run canceled");
    logInfo.mockImplementationOnce(() => controller.abort(reason));

    await expect(ensureSafeClone(project, controller.signal)).rejects.toBe(reason);

    expect(linkState(dir)).toBe("symlink");
    expect(await leftovers(project.id, dirname(dir))).toEqual([]);
  });

  it("refuses the old copy of a source that is outside the allowed root now", async () => {
    const { project, dir } = await projectWithOldFsCopy(kind);
    process.env.FS_PROJECT_ROOT = await mkdtemp(join(root, "other-root-"));

    try {
      const refused = ensureSafeClone(project);
      await expect(refused).rejects.toBeInstanceOf(CloneRebuildError);
      await expect(refused).rejects.toMatchObject({
        message: expect.not.stringContaining(root),
        cause: expect.objectContaining({ code: "source_outside_root" }),
      });
    } finally {
      process.env.FS_PROJECT_ROOT = root;
    }

    expect(linkState(dir)).toBe("symlink");
  });

  it("removes what a dead rebuild left behind, and only that", async () => {
    const { project, dir } = await projectWithOldFsCopy(kind);
    const parent = dirname(dir);
    const dead = `.${project.id}.tmp-dead`;
    const live = `.${project.id}.tmp-live`;
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    for (const name of [dead, live]) await mkdir(join(parent, name));
    await utimes(join(parent, dead), hourAgo, hourAgo);

    await ensureSafeClone(project);

    expect(await leftovers(project.id, parent)).toEqual([live]);
  });
});

describe("ensureSafeClone — the git clone of a filesystem source", () => {
  it("keeps the branch, the history and the source as the remote", async () => {
    const { project, dir } = await projectWithOldFsCopy("git");
    git(dir, "config", "core.hooksPath", "/tmp/hooks");

    await ensureSafeClone(project);

    expect(branchOf(dir)).toBe("refs/heads/main");
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("2");
    expect(originOf(dir)).toBe(project.repoPath);
    expect(git(dir, "config", "--get", "core.symlinks")).toBe("false");
    expect(git(dir, "config", "--default", "none", "--get", "core.hooksPath")).toBe("none");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });
});

describe("ensureSafeClone — the copy of a folder without git", () => {
  it.each(["EACCES", "EPERM"])("keeps the snapshot on %s reading a file or directory", async (code) => {
    const clone = await projectWithOldFsCopy("folder");
    const { project, dir } = clone;
    const fail = async () => { throw Object.assign(new Error("denied"), { code }); };
    for (const hook of ["beforeCopyFile", "beforeAccess"] as const) {
      fsHooks[hook] = fail;
      await expect(ensureSafeClone(project)).rejects.toMatchObject({
        code: "clone_rebuild_failed",
        cause: expect.objectContaining({ code }),
      });
      fsHooks[hook] = null;
      expect(linkState(dir)).toBe("symlink");
      expect(readFileSync(join(dir, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(await leftovers(project.id, dirname(dir))).toEqual([]);
    }
    await ensureSafeClone(project);
    expectSameSnapshot(clone);
  });

  it("refuses a copy that it cannot search before the deadline", async () => {
    const { project } = await projectWithOldFsCopy("folder");
    await ensureSafeClone(project);
    fsHooks.beforeOpendir = () => new Promise((resolve) => setTimeout(resolve, 100));

    await expect(ensureSafeClone(project, undefined, { deadlineMs: 20 })).rejects.toBeInstanceOf(
      CloneRebuildError
    );
  });

  it("stops the search when the caller cancels", async () => {
    const { project } = await projectWithOldFsCopy("folder");
    await ensureSafeClone(project);
    const controller = new AbortController();
    const reason = new Error("run canceled");
    const opened: string[] = [];
    fsHooks.beforeOpendir = async (path) => {
      opened.push(path);
      controller.abort(reason);
    };

    await expect(ensureSafeClone(project, controller.signal)).rejects.toBe(reason);

    expect(opened).toHaveLength(1);
  });

  it("refuses a copy that loses a file during the rebuild", async () => {
    const { project, dir } = await projectWithOldFsCopy("folder");
    fsHooks.beforeCopyFile = async (from) => {
      if (from.endsWith("a.ts")) await rm(from);
    };

    await expect(ensureSafeClone(project)).rejects.toBeInstanceOf(CloneRebuildError);

    expect(linkState(dir)).toBe("symlink");
    expect(await leftovers(project.id, dirname(dir))).toEqual([]);
  });
});

const FINDING_ROW = {
  id: "finding-1",
  auditResultId: "result-1",
  severity: "HIGH",
  status: "OPEN",
  source: "LLM",
  category: "security",
  title: "SQL injection",
  description: "desc",
  filePath: "src/a.ts",
  lineNumber: 7,
  codeSnippet: null,
  suggestion: null,
  findingRef: null,
  sourceMetadata: null,
  visibleInReport: true,
  acceptedRiskId: null,
  auditResult: { auditPrompt: { domain: "SECURITY" } },
};

function routeContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

it.each(["missing BYOK key", "no unmatched previous findings"])(
  "finishes a database-only comparison despite a broken checkout (%s)",
  async (reason) => {
    const clone = projectWithOldClone();
    await breakRebuild(clone);
    db.auditRun.findUnique.mockResolvedValue({
      id: "run-1",
      previousRunId: "run-0",
      reconciledAt: null,
      engine: "claude_api",
      keySource: reason === "missing BYOK key" ? "byok" : "managed",
      completedAt: new Date(),
      project: clone.project,
    });
    db.finding.findMany
      .mockResolvedValueOnce(reason === "missing BYOK key" ? [] : [{ ...FINDING_ROW, id: "fresh" }])
      .mockResolvedValueOnce([FINDING_ROW]);
    await reconcileCrossRun("run-1");
    expect(db.$transaction).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(linkState(clone.dir)).toBe("symlink");
  }
);

function startRun(
  { project, sha }: Pick<OldClone, "project" | "sha">,
  continueRun: boolean,
  signal?: AbortSignal
) {
  db.auditRun.findUnique.mockResolvedValue({
    id: "run-1",
    status: "PENDING",
    branch: "main",
    headSha: sha,
    retryCount: 1,
    engine: "claude_cli",
    keySource: "managed",
    project,
    results: [],
  });
  return runAudit("run-1", { continueRun, signal });
}

// Every consumer that can open the clone with no fetch before it. The failure
// of each one is what its caller sees when the clone cannot be rebuilt.
const CONSUMERS: {
  name: string;
  readers: string[];
  run: (clone: OldClone) => Promise<unknown>;
  expectRead?: (outcome: Promise<unknown>) => Promise<void>;
  expectRefused: (outcome: Promise<unknown>, clone: OldClone) => Promise<void>;
}[] = [
  {
    name: "a run that continues at the same commit",
    readers: ["static analyzers"],
    run: (clone) => startRun(clone, true),
    expectRead: async (outcome) => {
      await expect(outcome).rejects.toThrow(STOP_AFTER_READ);
      expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    },
    expectRefused: async (outcome) => {
      await expect(outcome).rejects.toBeInstanceOf(CloneRebuildError);
    },
  },
  {
    name: "the graph index job",
    readers: ["repo size", "graph index"],
    run: async ({ project }) => {
      mockGraphTransaction();
      db.project.findFirst.mockResolvedValue(project);
      await processGraphIndexJob({
        id: "job-1",
        data: { projectId: project.id, auditRunId: "run-1", triggeredBy: "manual-retry" },
        updateProgress: async () => {},
      } as unknown as Parameters<typeof processGraphIndexJob>[0]);
    },
    expectRefused: async (outcome) => {
      await expect(outcome).rejects.toThrow(/rebuild/);
    },
  },
  {
    name: "the manual retry of the graph index, with no run",
    readers: ["repo size", "graph index"],
    run: async ({ project }) => {
      mockGraphTransaction();
      db.project.findFirst.mockResolvedValue(project);
      db.graphIndexRun.findFirst.mockResolvedValueOnce({ id: "index-1" });
      await processGraphIndexJob({
        id: "job-1",
        data: { projectId: project.id, triggeredBy: "manual-retry", graphIndexRunId: "index-1" },
        updateProgress: async () => {},
      } as unknown as Parameters<typeof processGraphIndexJob>[0]);
    },
    expectRefused: async (outcome) => {
      await expect(outcome).rejects.toThrow(/rebuild/);
    },
  },
  {
    name: "the prompt job of a run",
    readers: ["project prompts"],
    run: async ({ project }) => {
      db.project.findFirst.mockResolvedValue(project);
      db.auditRun.findUnique.mockResolvedValue({ status: "PREPARING_PROMPTS", branch: "main" });
      await processors.get("prompt-generation")?.({
        data: { projectId: project.id, auditRunId: "run-1" },
        updateProgress: async () => {},
      });
    },
    expectRefused: async (outcome) => {
      await expect(outcome).rejects.toThrow(/rebuild/);
    },
  },
  {
    name: "the prompt job with no run",
    readers: ["project prompts"],
    run: async ({ project }) => {
      db.project.findFirst.mockResolvedValue(project);
      await processors.get("prompt-generation")?.({
        data: { projectId: project.id },
        updateProgress: async () => {},
      });
    },
    expectRefused: async (outcome) => {
      await expect(outcome).rejects.toThrow(/rebuild/);
    },
  },
  {
    name: "the refinement, forced by an admin or resumed",
    readers: ["refinement"],
    run: async ({ project }) => {
      db.auditRun.findUnique.mockResolvedValue({
        id: "run-1",
        projectId: project.id,
        status: "COMPLETED",
        branch: "main",
        engine: "claude_cli",
        keySource: "managed",
        project,
        refinementRun: null,
        results: [
          {
            id: FINDING_ROW.auditResultId,
            auditPrompt: FINDING_ROW.auditResult.auditPrompt,
            markdownRaw: "Security",
            findings: [{ ...FINDING_ROW, qualityStatus: null, visibleInReport: true }],
          },
        ],
      });
      return refineAuditRun("run-1", { force: true });
    },
    expectRefused: async (outcome) => {
      await expect(outcome).resolves.toMatchObject({ status: "FAILED" });
      expect(persistRefinement).toHaveBeenCalledExactlyOnceWith(
        "run-1",
        expect.anything(),
        "FAILED",
        expect.stringMatching(/rebuild/),
        undefined
      );
    },
  },
  {
    name: "the comparison with the previous run",
    readers: ["semantic match", "rescan"],
    run: async ({ project }) => {
      db.auditRun.findUnique.mockResolvedValue({
        id: "run-1",
        previousRunId: "run-0",
        reconciledAt: null,
        engine: "claude_cli",
        completedAt: new Date(),
        project,
      });
      db.finding.findMany
        .mockResolvedValueOnce([{ ...FINDING_ROW, id: "fresh", title: "Another finding" }])
        .mockResolvedValueOnce([FINDING_ROW]);
      await reconcileCrossRun("run-1");
    },
    expectRefused: async (outcome) => {
      await expect(outcome).rejects.toThrow(/rebuild/);
    },
  },
  {
    name: "the phase detection route",
    readers: ["phase detection"],
    run: async ({ project }) => {
      db.project.findFirst.mockResolvedValue(project);
      return detectPhases(
        new NextRequest(`http://localhost/api/projects/${project.id}/detect-phases`, {
          method: "POST",
        }),
        routeContext(project.id)
      );
    },
    expectRefused: expectUnavailable,
  },
  {
    name: "the single prompt route",
    readers: ["single prompt"],
    run: async ({ project }) => {
      db.project.findFirst.mockResolvedValue(project);
      return generateOne(
        new NextRequest(`http://localhost/api/projects/${project.id}/prompt-configs/generate-one`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ domain: "SECURITY" }),
        }),
        routeContext(project.id)
      );
    },
    expectRefused: expectUnavailable,
  },
];

function mockGraphTransaction() {
  db.$transaction.mockImplementation(async (ops) =>
    typeof ops === "function" ? ops(db) : Promise.all(ops)
  );
}

async function expectUnavailable(outcome: Promise<unknown>, { project }: OldClone): Promise<void> {
  // The routes get a filesystem copy from `ensureFsWorkingCopy`, which has its
  // own error codes. A 400 carries its code in `errors`.
  const refused =
    !projectSchema.isGithubRepoType(project.repoType)
      ? {
          status: 400,
          body: {
            error: expect.stringMatching(/^copy_failed: /),
            errors: { code: "copy_failed" },
          },
        }
      : {
          status: 503,
          body: { error: expect.stringMatching(/rebuild/), code: "clone_rebuild_failed" },
        };
  const response = (await outcome) as Response;
  expect(response.status).toBe(refused.status);
  const body: unknown = await response.json();
  expect(body).toEqual(refused.body);
  expect(JSON.stringify(body)).not.toContain(root);
}

describe("a consumer that opens the clone with no fetch before it", () => {
  const seen: { reader: string; link: string; nested: string | null; head: string | null }[] = [];

  beforeEach(() => {
    startPromptGenerationWorker();
    seen.length = 0;
    read.mockImplementation((reader: string, path: string) => {
      seen.push({
        reader,
        link: linkState(path),
        nested: existsSync(join(path, "src")) ? linkState(path, NESTED_LINK) : null,
        head: headOf(path),
      });
    });
  });

  it("uses the shared GitHub classification for the public route error", async () => {
    const clone = await projectWithOldFsCopy("folder");
    await breakRebuild(clone);
    const classify = vi.spyOn(projectSchema, "isGithubRepoType").mockReturnValue(false);
    try {
      const project = { ...clone.project, repoType: "github_pat" as const };
      db.project.findFirst.mockResolvedValue(project);
      await expectUnavailable(
        detectPhases(
          new NextRequest(`http://localhost/api/projects/${project.id}/detect-phases`, { method: "POST" }),
          routeContext(project.id)
        ),
        { ...clone, project }
      );
      expect(read).not.toHaveBeenCalled();
    } finally {
      classify.mockRestore();
    }
  });

  it.each(CONSUMERS)("reads a rebuilt clone of the same commit: $name", async ({ run, readers, expectRead }) => {
    const clone = projectWithOldClone();
    // The branch moved on GitHub. These consumers read the commit on disk.
    await commitToRemote("main", `${clone.project.id}.txt`);

    if (expectRead) await expectRead(run(clone));
    else await run(clone);

    expect(seen).toEqual(
      readers.map((reader) => ({ reader, link: HOST_FILE, nested: null, head: clone.sha }))
    );
    expect(await leftovers(clone.project.id)).toEqual([]);
  });

  it.each(CONSUMERS)(
    "opens nothing when the clone cannot be rebuilt: $name",
    async ({ run, expectRefused }) => {
      const clone = projectWithOldClone();
      await breakRebuild(clone);

      await expectRefused(run(clone), clone);

      expect(seen).toEqual([]);
      expect(await leftovers(clone.project.id)).toEqual([]);
      await expect(access(clone.dir)).resolves.toBeUndefined();
    }
  );

  describe.each(FS_KINDS)("on the working copy of a filesystem project (%s source)", (kind) => {
    it.each(CONSUMERS)("reads a rebuilt copy of the same snapshot: $name", async ({ run, readers, expectRead }) => {
      const clone = await projectWithOldFsCopy(kind);

      if (expectRead) await expectRead(run(clone));
      else await run(clone);

      expect(seen).toEqual(
        readers.map((reader) => ({ reader, link: HOST_FILE, nested: HOST_FILE, head: clone.sha }))
      );
      expectSameSnapshot(clone);
      expect(await leftovers(clone.project.id, dirname(clone.dir))).toEqual([]);
    });

    it.each(CONSUMERS)(
      "opens nothing when the copy cannot be rebuilt: $name",
      async ({ run, expectRefused }) => {
        const clone = await projectWithOldFsCopy(kind);
        await breakRebuild(clone);

        await expectRefused(run(clone), clone);

        expect(seen).toEqual([]);
        expect(await leftovers(clone.project.id, dirname(clone.dir))).toEqual([]);
        expect(linkState(clone.dir)).toBe("symlink");
      }
    );
  });
});
