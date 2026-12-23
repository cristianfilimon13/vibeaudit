// @vitest-environment node
/**
 * The filesystem-project flow across its parts, with real git and a
 * real disk. The repo-clone worker (its CLONE phase) builds the working
 * copy, reads its HEAD and picks the next phase; the context builder then reads
 * the copy at the path every later phase resolves. Each part has its own test
 * against a mock of the others (`repo-clone-worker.test.ts` mocks the copy and
 * the HEAD read); this one runs them together. Only the database, the queues
 * and BullMQ are stubbed.
 */
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

const graphQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: graphQueueAdd }),
}));
const promptQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: promptQueueAdd }),
}));
const auditQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: auditQueueAdd }),
}));

const mockTransitionRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/run-transitions", () => ({
  transitionRun: (...args: unknown[]) => mockTransitionRun(...args),
}));
vi.mock("@/lib/audit/run-checks", () => ({
  isRunCanceled: () => Promise.resolve(false),
}));
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: () => Promise.resolve(false),
}));
vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: vi.fn(),
  SourceDisconnectedError: class SourceDisconnectedError extends Error {},
}));

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction(write: (tx: unknown) => Promise<unknown>) {
      return write(this);
    },
    auditRun: { findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args) },
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
  },
}));

type Processor = (job: { data: { projectId: string; auditRunId?: string } }) => Promise<void>;
const workerState = vi.hoisted(() => ({ processor: null as Processor | null }));
vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (this: Record<string, unknown>, _name: string, processor: Processor) {
    workerState.processor = processor;
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
}));

import { AuditDomain } from "@/generated/prisma";
import { buildContext } from "@/lib/audit/context-builder";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { startRepoCloneWorker, stopRepoCloneWorker } from "@/lib/queue/repo-clone-worker";
import { getFsWorkingCopyPath } from "@/lib/repo/fs-working-copy";
import { ensureGraphStoreDir, getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { scrubProcessEnv } from "../../scrubbed-env";

/**
 * The scrubbed test env, isolated from any git config: no signing, no hooks,
 * a fixed identity. Read at call time, so it never holds the host env.
 */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  );

let root: string;
let appCheckout: string;
let restoreEnv: () => Promise<void>;
let seq = 0;

beforeAll(async () => {
  // Git runs as a child process here (the test's own commands and simple-git in
  // the copy code): it gets no host credential, no host git config or hook, and
  // no GIT_DIR from a hook. The restore puts back every variable the test set.
  restoreEnv = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "vibeaudit-fs-flow-"));
  // The default `./repos`: the copies live inside the app's own git checkout.
  appCheckout = join(root, "app");
  await mkdir(appCheckout);
  git(appCheckout, "init", "-q", "-b", "main");
  await writeFile(join(appCheckout, "README.md"), "app\n");
  git(appCheckout, "add", "README.md");
  git(appCheckout, "commit", "-q", "-m", "app: initial");
  process.env.CLONE_BASE_DIR = join(appCheckout, "repos");
  // Every copy checks the allowed filesystem root again: the sources live under `root`.
  vi.stubEnv("FS_PROJECT_ROOT", root);
  vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "true");
  startRepoCloneWorker();
});

afterAll(async () => {
  await stopRepoCloneWorker();
  vi.unstubAllEnvs();
  await restoreEnv();
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mockProjectUpdate.mockResolvedValue({});
  mockTransitionRun.mockResolvedValue(true);
  process.env.AUDIT_GRAPH_INDEXING_ENABLED = "true";
});

/** A git source on `main`, with a `feature` branch that adds src/feature.ts. */
async function makeGitSource(): Promise<string> {
  const src = join(root, `git-source-${++seq}`);
  await mkdir(join(src, "src"), { recursive: true });
  git(src, "init", "-q", "-b", "main");
  await writeFile(join(src, "src", "main.ts"), "export const main = 1;\n");
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "main");
  git(src, "checkout", "-q", "-b", "feature");
  await writeFile(join(src, "src", "feature.ts"), "export const feature = 1;\n");
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "feature");
  git(src, "checkout", "-q", "main");
  return src;
}

/** A folder without git. */
async function makePlainSource(): Promise<string> {
  const src = join(root, `plain-source-${++seq}`);
  await mkdir(join(src, "src", "lib"), { recursive: true });
  await writeFile(join(src, "src", "lib", "util.ts"), "export const util = 1;\n");
  return src;
}

function project(id: string, repoPath: string, branch: string) {
  return {
    id,
    repoType: "filesystem",
    repoPath,
    branch,
    userId: "user-1",
    name: "Local app",
    autoStartFirstAudit: false,
    graphSkipped: false,
  };
}

async function runCloneJob(p: ReturnType<typeof project>, auditRunId: string) {
  mockProjectFindFirst.mockResolvedValue(p);
  expect(workerState.processor).not.toBeNull();
  await workerState.processor!({ data: { projectId: p.id, auditRunId } });
}

const repoStatuses = () =>
  mockProjectUpdate.mock.calls.map(([args]) => (args as { data: { repoStatus: string } }).data.repoStatus);

// Real git clones: a cold run takes seconds, not milliseconds.
describe("filesystem project: clone phase → working copy → audit context", { timeout: 30_000 }, () => {
  it("a git source: copies the project's branch where the audit reads, indexes it, and leaves the source as it was", async () => {
    const src = await makeGitSource();
    const p = project("proj-git", src, "feature");

    await runCloneJob(p, "run-git");

    const copy = resolveLocalPath(p);
    expect(copy).toBe(getFsWorkingCopyPath(p.id));
    expect(copy).toBe(join(appCheckout, "repos", "fs", p.id));
    expect(git(copy, "rev-parse", "HEAD")).toBe(git(src, "rev-parse", "feature"));

    // A commit to index: the graph phase follows, on the run's own queue.
    expect(repoStatuses()).toEqual(["CLONING", "INDEXING"]);
    expect(mockTransitionRun).toHaveBeenCalledWith("run-git", "PREPARING_INDEX", expect.anything());
    expect(graphQueueAdd).toHaveBeenCalledWith(
      "graph-index",
      expect.objectContaining({ projectId: p.id, auditRunId: "run-git", triggeredBy: "post-clone" })
    );
    expect(auditQueueAdd).not.toHaveBeenCalled();

    // The audit reads the branch from the copy the clone phase built.
    const context = await buildContext(resolveLocalPath(p), AuditDomain.CODE_QUALITY, p.branch);
    expect(context).toContain("--- src/feature.ts ---");

    // The source is only read: same branch, clean tree, no index of ours.
    expect(git(src, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(src, "status", "--porcelain")).toBe("");
    expect(await exists(join(src, ".audit-graph"))).toBe(false);
  });

  it("a folder without git: no commit to index, so READY_NO_GRAPH and straight to the audit", async () => {
    const src = await makePlainSource();
    const p = project("proj-plain", src, "main");

    await runCloneJob(p, "run-plain");

    // The copy sits inside the app's checkout, yet it has no HEAD of its own.
    const copy = resolveLocalPath(p);
    expect(await exists(join(copy, "src", "lib", "util.ts"))).toBe(true);
    expect(repoStatuses()).toEqual(["CLONING", "READY_NO_GRAPH"]);
    expect(graphQueueAdd).not.toHaveBeenCalled();
    expect(mockTransitionRun).toHaveBeenCalledWith("run-plain", "PENDING", expect.anything());
    expect(auditQueueAdd).toHaveBeenCalledWith(
      "audit-run-plain",
      expect.objectContaining({ auditRunId: "run-plain" }),
      { jobId: "run-plain" }
    );

    const context = await buildContext(resolveLocalPath(p), AuditDomain.CODE_QUALITY, p.branch);
    expect(context).toContain("--- src/lib/util.ts ---");
    expect(await readdir(src)).toEqual(["src"]);
  });

  it("a branch the source does not have: the clone phase fails the run, and no copy is left", async () => {
    const src = await makeGitSource();
    const p = project("proj-nobranch", src, "missing");

    await expect(runCloneJob(p, "run-nobranch")).rejects.toMatchObject({ code: "branch_not_found" });

    expect(mockProjectUpdate).toHaveBeenLastCalledWith({
      where: { id: p.id, deletedAt: null },
      data: { repoStatus: "FAILED", repoCloneError: "branch_not_found" },
    });
    expect(mockTransitionRun).toHaveBeenCalledWith(
      "run-nobranch",
      "FAILED",
      expect.anything(),
      expect.objectContaining({ failedPhase: "CLONE" }),
      expect.objectContaining({ project: expect.anything() })
    );
    expect(graphQueueAdd).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
    expect(await exists(resolveLocalPath(p))).toBe(false);
  });

  it("a run on another branch: the copy is on the branch of the run", async () => {
    const src = await makeGitSource();
    const p = project("proj-off-main", src, "main");
    mockAuditRunFindUnique.mockResolvedValue({ headSha: null, branch: "feature" });

    await runCloneJob(p, "run-off-main");

    expect(git(resolveLocalPath(p), "rev-parse", "HEAD")).toBe(git(src, "rev-parse", "feature"));

    // The next default run goes back to the main branch.
    mockAuditRunFindUnique.mockResolvedValue({ headSha: null, branch: null });
    await runCloneJob(p, "run-main");

    expect(git(resolveLocalPath(p), "rev-parse", "HEAD")).toBe(git(src, "rev-parse", "main"));
  });

  it("a second run refreshes the copy to the source's new commit", async () => {
    const src = await makeGitSource();
    const p = project("proj-refresh", src, "main");
    await runCloneJob(p, "run-refresh-1");

    git(src, "checkout", "-q", "main");
    await writeFile(join(src, "src", "later.ts"), "export const later = 1;\n");
    git(src, "add", ".");
    git(src, "commit", "-q", "-m", "later");
    await runCloneJob(p, "run-refresh-2");

    expect(git(resolveLocalPath(p), "rev-parse", "HEAD")).toBe(git(src, "rev-parse", "main"));
    const context = await buildContext(resolveLocalPath(p), AuditDomain.CODE_QUALITY, p.branch);
    expect(context).toContain("--- src/later.ts ---");
  });
});

/** The project's graph store, with a db file in it. */
async function seedGraphStore(projectId: string): Promise<string> {
  await ensureGraphStoreDir(projectId);
  const dbPath = getGraphStoreDbPath(projectId);
  await writeFile(dbPath, "graph");
  return dbPath;
}

describe("filesystem project: the graph is not in the working copy", { timeout: 30_000 }, () => {
  it("a git source: a refresh cleans everything untracked, .audit-graph/ included", async () => {
    const src = await makeGitSource();
    const p = project("proj-git-clean", src, "main");
    await runCloneJob(p, "run-git-clean-1");
    const copy = resolveLocalPath(p);
    await mkdir(join(copy, ".audit-graph"));
    await writeFile(join(copy, ".audit-graph", "graph.sqlite"), "left over");
    const storeDb = await seedGraphStore(p.id);

    await runCloneJob(p, "run-git-clean-2");

    expect(await exists(join(copy, ".audit-graph"))).toBe(false);
    expect(git(copy, "status", "--porcelain")).toBe("");
    // The store is outside the copy: the refresh leaves it alone.
    expect(await exists(storeDb)).toBe(true);
  });

  it("a folder without git: a refresh carries nothing of the old copy over", async () => {
    const src = await makePlainSource();
    const p = project("proj-plain-swap", src, "main");
    await runCloneJob(p, "run-plain-swap-1");
    const copy = resolveLocalPath(p);
    await mkdir(join(copy, ".audit-graph"));
    await writeFile(join(copy, ".audit-graph", "graph.sqlite"), "left over");
    const storeDb = await seedGraphStore(p.id);

    await runCloneJob(p, "run-plain-swap-2");

    expect(await exists(join(copy, ".audit-graph"))).toBe(false);
    expect(await readdir(copy)).toEqual(["src"]);
    expect(await exists(storeDb)).toBe(true);
  });

  it("a folder without git: its own .audit-graph/ is copied like any other folder", async () => {
    const src = await makePlainSource();
    await mkdir(join(src, ".audit-graph"));
    await writeFile(join(src, ".audit-graph", "notes.md"), "the project's own\n");
    const p = project("proj-plain-own", src, "main");

    await runCloneJob(p, "run-plain-own");

    expect(await exists(join(resolveLocalPath(p), ".audit-graph", "notes.md"))).toBe(true);
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
