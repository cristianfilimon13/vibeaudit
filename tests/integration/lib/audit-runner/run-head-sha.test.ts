// @vitest-environment node
/**
 * A non-git working copy
 * sits under `<CLONE_BASE_DIR>/fs/<id>`. With the default `./repos` that folder
 * is inside the app's own checkout, so a plain `git rev-parse HEAD` there gives
 * the app's HEAD. `git-head.test.ts` pins the helper; this test pins the
 * runner's own read: the sha it stores on the run comes from the copy, through
 * the real repo-manager path and the real git helper.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scrubProcessEnv } from "../../../scrubbed-env";

const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAcceptedRiskFindMany = vi.hoisted(() => vi.fn());
const mockTransitionRun = vi.hoisted(() => vi.fn());
const graph = vi.hoisted(() => ({
  enabled: false,
  indexRepo: vi.fn(),
  project: { findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  graphIndexRun: { create: vi.fn(), update: vi.fn() },
}));

// Keep the graph freshness check and the runner's error handling together.
vi.mock("@/lib/audit/graph/indexer", () => ({ indexRepo: graph.indexRepo }));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
      update: (...args: unknown[]) => mockAuditRunUpdate(...args),
    },
    acceptedRisk: { findMany: (...args: unknown[]) => mockAcceptedRiskFindMany(...args) },
    project: graph.project,
    graphIndexRun: graph.graphIndexRun,
    $transaction: (writes: Promise<unknown>[] | ((tx: typeof graph) => Promise<unknown>)) =>
      typeof writes === "function" ? writes(graph) : Promise.all(writes),
  },
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: () => Promise.resolve({ engine: "codex_cli" }),
}));

// Refuse RUNNING by default. Only the graph failure case proceeds past the SHA write.
vi.mock("@/lib/audit/run-transitions", () => ({
  transitionRun: (...args: unknown[]) => mockTransitionRun(...args),
  updateAuditRunCanonicalFields: vi.fn(),
}));

// repo-manager reads CLONE_BASE_DIR through validateEnv.
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: graph.enabled,
    CLONE_BASE_DIR: process.env.CLONE_BASE_DIR,
  }),
}));

import { runAudit } from "@/lib/audit/runner";

let restoreEnv: () => Promise<void>;
const GIT_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

let root: string;
let appCheckout: string;
let appHead: string;

beforeAll(async () => {
  restoreEnv = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "vibeaudit-run-head-sha-"));
  appCheckout = join(root, "app");
  await mkdir(appCheckout);
  git(appCheckout, "init", "-q", "-b", "main");
  await writeFile(join(appCheckout, "README.md"), "app\n");
  git(appCheckout, "add", "README.md");
  git(appCheckout, "commit", "-q", "-m", "app: initial");
  appHead = git(appCheckout, "rev-parse", "HEAD");
  // The default `./repos`: the working copies live inside the app's checkout.
  process.env.CLONE_BASE_DIR = join(appCheckout, "repos");
});

afterAll(async () => {
  await restoreEnv();
  await rm(root, { recursive: true, force: true });
});

function runFor(projectId: string) {
  return {
    id: `run-${projectId}`,
    status: "PENDING",
    engine: "codex_cli",
    branch: null,
    headSha: null,
    keySource: null,
    retryCount: 0,
    results: [],
    project: {
      id: projectId,
      name: "My app",
      repoType: "filesystem",
      repoPath: join(root, "source"),
      branch: "main",
      useByok: false,
    },
  };
}

/** The headSha the runner wrote on the run. */
function storedHeadSha(): unknown {
  const write = mockAuditRunUpdate.mock.calls.find(
    ([args]) => (args as { data: object }).data && "headSha" in (args as { data: object }).data
  );
  expect(write, "the runner never stored a headSha").toBeDefined();
  return (write![0] as { data: { headSha: unknown } }).data.headSha;
}

async function gitCopy(id: string) {
  const copy = join(appCheckout, "repos", "fs", id);
  await mkdir(copy, { recursive: true });
  git(copy, "init", "-q", "-b", "main");
  // The runner rebuilds a copy without this setting.
  git(copy, "config", "core.symlinks", "false");
  await writeFile(join(copy, "index.ts"), "export {};\n");
  git(copy, "add", "index.ts");
  git(copy, "commit", "-q", "-m", "copy: initial");
  return git(copy, "rev-parse", "HEAD");
}

describe("runAudit stores the working copy's HEAD on the run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    graph.enabled = false;
    mockAuditRunUpdate.mockResolvedValue({});
    mockAcceptedRiskFindMany.mockResolvedValue([]);
    mockTransitionRun.mockResolvedValue(false);
  });

  it("stores no sha for a plain-folder copy inside the app's checkout, not the app's HEAD", async () => {
    const copy = join(appCheckout, "repos", "fs", "plain");
    await mkdir(copy, { recursive: true });
    await writeFile(join(copy, "index.ts"), "export {};\n");
    mockAuditRunFindUnique.mockResolvedValue(runFor("plain"));

    await runAudit("run-plain");

    expect(storedHeadSha()).toBeNull();
    expect(storedHeadSha()).not.toBe(appHead);
    expect(mockTransitionRun).toHaveBeenCalledWith("run-plain", "RUNNING", expect.anything(), expect.anything());
  });

  it("stores the copy's own HEAD for a git copy inside the app's checkout", async () => {
    const copyHead = await gitCopy("gitcopy");
    mockAuditRunFindUnique.mockResolvedValue(runFor("gitcopy"));

    await runAudit("run-gitcopy");

    expect(copyHead).not.toBe(appHead);
    expect(storedHeadSha()).toBe(copyHead);
  });

  it("carries the same public index failure to the project, graph run and audit run", async () => {
    const run = runFor("indexfailure");
    const sha = await gitCopy(run.project.id);
    graph.enabled = true;
    mockAuditRunFindUnique.mockResolvedValue(run);
    mockTransitionRun.mockResolvedValue(true);
    graph.project.findFirst.mockResolvedValue({
      ...run.project, repoStatus: "READY", graphSkipped: false, lastIndexedSha: null,
    });
    graph.project.updateMany.mockResolvedValue({ count: 1 });
    graph.graphIndexRun.create.mockResolvedValue({ id: "graph-run" });
    graph.graphIndexRun.update.mockResolvedValue({});
    graph.project.update.mockResolvedValue({});
    graph.indexRepo.mockRejectedValueOnce(new Error("Cannot read /private/tenant/index.sqlite"));

    await runAudit(run.id);

    const errorMessage = "Graph indexing failed. The details are in the server log (run run-indexfailure).";
    expect(storedHeadSha()).toBe(sha);
    expect(graph.indexRepo).toHaveBeenCalledOnce();
    expect(graph.graphIndexRun.update).toHaveBeenCalledWith({
      where: { id: "graph-run" },
      data: expect.objectContaining({ status: "FAILED", errorMessage }),
    });
    expect(graph.project.update).toHaveBeenCalledWith({
      where: { id: run.project.id },
      data: { repoStatus: "FAILED", graphIndexError: errorMessage },
    });
    expect(mockTransitionRun).toHaveBeenLastCalledWith(
      run.id, "FAILED", expect.anything(), expect.objectContaining({ failedPhase: "AUDIT", errorMessage })
    );
  });
});
