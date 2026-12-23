// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as repoManager from "@/lib/github/repo-manager";
import { CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import { startRepoCloneWorker, stopRepoCloneWorker } from "@/lib/queue/repo-clone-worker";
import { isAlive, killIfAlive, readPidFile } from "../audit/fixtures/process-helpers";
import { scrubProcessEnv } from "../../scrubbed-env";

type Job = { data: { projectId: string; auditRunId?: string } };
const state = vi.hoisted(() => ({
  pollMs: 30,
  processor: null as null | ((job: Job) => Promise<void>),
  release: vi.fn(),
  stop: vi.fn(),
  enqueue: vi.fn(),
  email: vi.fn(),
  marker: vi.fn(),
  get: vi.fn(),
  db: {
    $transaction(write: (tx: unknown) => Promise<unknown>) { return write(this); },
    project: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    auditRun: { findUnique: vi.fn(), updateMany: vi.fn() },
  },
}));

vi.mock("bullmq", () => ({
  Worker: class {
    constructor(_queue: string, processor: typeof state.processor) { state.processor = processor; }
    on() {}
    async close() {}
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: state.db }));
vi.mock("@/lib/queue/project-lock", () => ({
  acquireProjectLock: async () => ({
    held: true, signal: new AbortController().signal, db: state.db, release: state.release,
  }),
}));
vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
vi.mock("@/lib/audit/run-cancellation", async (original) => {
  const real = await original<typeof import("@/lib/audit/run-cancellation")>();
  return {
    ...real,
    watchRunCancellation: async (id: string) => {
      const watcher = await real.watchRunCancellation(id, { pollMs: state.pollMs });
      return { signal: watcher.signal, stop: () => { watcher.stop(); state.stop(); } };
    },
  };
});
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/github/client", () => ({ createUserOctokit: () => ({ repos: { get: state.get } }) }));
vi.mock("@/lib/github/credentials", async () => ({
  SourceDisconnectedError: (await import("@/lib/github/errors")).SourceDisconnectedError,
  getCredentialForProject: async () => ({ kind: "pat", token: "ghp_fixture" }),
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => ({ set: state.marker }) }));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: state.enqueue, getJobs: async () => [] }),
}));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: state.enqueue }),
}));
vi.mock("@/lib/queue/audit-queue", () => ({ getAuditQueue: () => ({ add: state.enqueue }) }));
vi.mock("@/lib/audit/prompt-generator", () => ({ projectNeedsPromptGeneration: async () => true }));
vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: state.email,
}));

const projectId = "project";
const job = { data: { projectId, auditRunId: "run" } };
let dir: string;
let restore: () => Promise<void>;
let status: string;

beforeEach(async () => {
  vi.clearAllMocks();
  restore = await scrubProcessEnv();
  dir = await mkdtemp(join(tmpdir(), "clone-worker-cancel-"));
  vi.stubEnv("PATH", dir + ":" + process.env.PATH);
  vi.stubEnv("CLONE_BASE_DIR", join(dir, "clones"));
  vi.stubEnv("AUDIT_GRAPH_INDEXING_ENABLED", "false");
  state.get.mockResolvedValue({ data: { size: 1 } });
  state.db.project.findFirst.mockResolvedValue({
    id: projectId, userId: "user", name: "Project", repoType: "github_pat",
    repoPath: "https://github.com/acme/project.git", branch: "main",
    autoStartFirstAudit: false, graphSkipped: true,
  });
  status = "PREPARING_CLONE";
  state.db.auditRun.findUnique.mockImplementation(async () => ({
    status, headSha: null, branch: "main", triggeredBy: "auto_first_run",
  }));
  state.db.auditRun.updateMany.mockResolvedValue({ count: 1 });
  startRepoCloneWorker();
});

afterEach(async () => {
  await stopRepoCloneWorker();
  vi.unstubAllEnvs();
  await restore();
  await rm(dir, { recursive: true, force: true });
});

it("waits for the real git group before cleanup and releases the worker for the next job", async () => {
  const pidFile = join(dir, "git.pid");
  const target = join(dir, "clones", projectId);
  await writeFile(join(dir, "git"), [
    "#!/bin/sh",
    "trap '' TERM",
    `mkdir -p "${target}"`,
    `echo $$ > "${pidFile}"`,
    "exec sleep 30",
  ].join("\n"), { mode: 0o755 });

  const pending = state.processor!(job);
  const pid = await readPidFile(pidFile);
  let aliveWhenReleased = true;
  state.release.mockImplementationOnce(() => { aliveWhenReleased = isAlive(pid); });
  try {
    expect(existsSync(target)).toBe(true);
    const start = Date.now();
    status = "CANCELED";
    await pending;
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(CLI_KILL_GRACE_MS - 10);
    expect(elapsed).toBeLessThan(state.pollMs + CLI_KILL_GRACE_MS + 1_500);
    expect(isAlive(pid)).toBe(false);
    expect(aliveWhenReleased).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(state.db.project.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: projectId, repoStatus: "CLONING" }),
      data: { repoStatus: "PENDING" },
    }));
    expect(state.db.project.update).toHaveBeenCalledOnce();
    expect(state.db.auditRun.updateMany).toHaveBeenCalledOnce();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.email).not.toHaveBeenCalled();
    expect(state.marker).not.toHaveBeenCalled();
    expect(state.stop).toHaveBeenCalledOnce();
    expect(state.release).toHaveBeenCalledOnce();

    // The next manual job starts immediately. Its own error has no run to notify.
    await writeFile(join(dir, "git"), "#!/bin/sh\nexit 2\n");
    await expect(state.processor!({ data: { projectId } })).rejects.toThrow("Git command failed");
    expect(state.get).toHaveBeenCalledTimes(2);
    expect(state.stop).toHaveBeenCalledOnce();
    expect(state.release).toHaveBeenCalledTimes(2);
    expect(state.email).not.toHaveBeenCalled();
  } finally {
    killIfAlive(pid);
  }
}, 15_000);

it("does not start git when the first poll finds the run already canceled", async () => {
  status = "CANCELED";
  await state.processor!(job);
  expect(state.get).not.toHaveBeenCalled();
  expect(state.stop).toHaveBeenCalledOnce();
  expect(state.db.project.update).not.toHaveBeenCalled();
  expect(state.email).not.toHaveBeenCalled();
});

it("sends one eligible email for a real clone failure", async () => {
  await writeFile(join(dir, "git"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  await expect(state.processor!(job)).rejects.toThrow("Git command failed");
  expect(state.email).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId, reason: "clone_failed" }));
  expect(state.db.auditRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: "FAILED", failedPhase: "CLONE" }),
  }));
  expect(state.stop).toHaveBeenCalledOnce();
  expect(state.enqueue).not.toHaveBeenCalled();
});

it("releases the checkout on cancel even when the advisory marker write stalls", async () => {
  const clone = vi.spyOn(repoManager, "cloneRepo").mockResolvedValueOnce(undefined);
  const head = vi.spyOn(repoManager, "readLocalHeadSha").mockResolvedValueOnce("a".repeat(40));
  state.marker.mockImplementationOnce(() => {
    status = "CANCELED";
    return new Promise(() => {});
  });
  try {
    await state.processor!(job);
    expect(state.marker).toHaveBeenCalledOnce();
    expect(state.release).toHaveBeenCalledOnce();
    expect(state.stop).toHaveBeenCalledOnce();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.email).not.toHaveBeenCalled();
  } finally {
    clone.mockRestore();
    head.mockRestore();
  }
}, 3_000);
