import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "bullmq";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dbClient } from "../setup";
import { projectOwner } from "@/lib/queue/project-work";
import { processPromptGenerationJob } from "@/lib/queue/prompt-generation-worker";
import { processGraphIndexJob } from "@/lib/queue/graph-index-worker";
import { processWatchdogScanJob } from "@/lib/queue/watchdog-worker";
import * as locks from "@/lib/queue/project-lock";
import { signJobData } from "@/lib/queue/signing";
import { POST as retryGraph } from "@/app/api/projects/[id]/graph/retry/route";
import { POST as clone } from "@/app/api/projects/[id]/clone/route";
import { ensureGraphFresh } from "@/lib/audit/graph/fresh";

// Real project and checkout locks. Only the external work and handoffs are fakes.
const edge = vi.hoisted(() => ({
  id: "", add: vi.fn(), clone: vi.fn(), generate: vi.fn(), index: vi.fn(), missing: vi.fn(), getJob: vi.fn(),
}));
vi.mock("@/lib/prisma", async () => ({
  // Limit the watchdog's discovery queries to this test's committed rows.
  prisma: (await import("../setup")).dbClient.$extends({
    query: {
      $allModels: {
        findMany({ model, args, query }) {
          if (model === "GraphIndexRun" || model === "AuditRun") {
            args.where = { ...args.where, projectId: edge.id };
          }
          return query(args);
        },
      },
    },
  }),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: edge.id } }) }));
vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: async () => null }));
vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLockStrict: async () => ({ status: "idle" }) }));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ name: "graph-index", add: edge.add, getJob: edge.getJob }),
}));
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  enqueueManualClone: edge.clone, isManualCloneHeld: async () => false,
}));
vi.mock("@/lib/github/credentials", () => ({ getCredentialForProject: async () => ({ kind: "pat" }) }));
vi.mock("@/lib/github/repo-access", () => ({ checkProjectGithubAccess: async () => ({ ok: true }) }));
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => "/unused" }));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => undefined }));
vi.mock("@/lib/audit/prompt-generator", () => ({
  generateProjectPrompts: edge.generate,
  projectNeedsPromptGeneration: edge.missing,
}));
vi.mock("@/lib/audit/graph/indexer", () => ({ indexRepo: edge.index }));
vi.mock("@/lib/audit/graph/sqlite", () => ({ isGraphStoreCurrent: async () => false }));
vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: async () => "a".repeat(40) }));
vi.mock("@/lib/logger", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

let dir: string;
beforeEach(async () => {
  vi.resetAllMocks();
  dir = await mkdtemp(join(tmpdir(), "ownership-"));
  vi.stubEnv("CLONE_BASE_DIR", dir);
  vi.stubEnv("AUTH_SECRET", crypto.randomUUID());
  const id = crypto.randomUUID();
  edge.id = id;
  await dbClient.user.create({
    data: {
      id, email: `owner-${id}@example.com`,
      projects: { create: { id, slug: id, name: id, repoPath: dir, repoStatus: "FAILED" } },
    },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await dbClient.project.deleteMany({ where: { id: edge.id, userId: edge.id } });
  await dbClient.user.deleteMany({ where: { id: edge.id } });
  await rm(dir, { recursive: true, force: true });
});

it("keeps deferred retries pending, then closes only the job that ended without a successor", async () => {
  const pending = await dbClient.graphIndexRun.create({ data: {
    projectId: edge.id, status: "PENDING", triggeredBy: "manual-retry",
    createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
  } });
  const current = () => dbClient.graphIndexRun.findUniqueOrThrow({ where: { id: pending.id } });
  const data = { projectId: edge.id, graphIndexRunId: pending.id, triggeredBy: "manual-retry" };
  const id = `graph-retry-${pending.id}`;
  const moveToDelayed = vi.fn();
  const job = {
    id, name: "graph-index", queueName: "graph-index", moveToDelayed,
    data: signJobData("graph-index", "graph-index", data),
  } as unknown as Job;
  const acquire = vi.spyOn(locks, "acquireProjectLock");
  acquire.mockRejectedValueOnce(new locks.ProjectLockLostError());
  await expect(processGraphIndexJob(job, "owner")).rejects.toThrow("bullmq:movedToDelayed");
  expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "owner");
  edge.getJob.mockResolvedValue({ getState: async () => "delayed" });
  await processWatchdogScanJob();
  expect((await current()).status).toBe("PENDING");

  // A move that failed, unlike a DelayedError, can exhaust the only attempt.
  acquire.mockRejectedValueOnce(new locks.ProjectLockLostError());
  moveToDelayed.mockRejectedValueOnce(new Error("handoff failed"));
  await expect(processGraphIndexJob(job, "owner")).rejects.toThrow("handoff failed");
  edge.getJob.mockRejectedValueOnce(new Error("Redis offline"));
  await processWatchdogScanJob();
  expect((await current()).status).toBe("PENDING");
  edge.getJob.mockResolvedValue({ getState: async () => "failed" });
  const next = await dbClient.graphIndexRun.create({ data: { status: "PENDING", triggeredBy: "manual-retry", projectId: edge.id } });
  await processWatchdogScanJob();
  expect(await current()).toMatchObject({ status: "FAILED", completedAt: expect.any(Date) });
  expect(edge.getJob).toHaveBeenCalledWith(id);
  expect((await dbClient.graphIndexRun.findUniqueOrThrow({ where: { id: next.id } })).status).toBe("PENDING");
});

const project = () => dbClient.project.findUniqueOrThrow({ where: { id: edge.id } });
const request = () => new NextRequest("http://localhost/test", { method: "POST" });
const context = () => ({ params: Promise.resolve({ id: edge.id }) });

// Terminate only the backend this test acquired. The lock's abort signal is a
// barrier: the assertion cannot race the socket's end event.
async function loseSession() {
  const owner = projectOwner(edge.id);
  const [row] = await owner.db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  await dbClient.$queryRaw`SELECT pg_terminate_backend(${row.pid}::integer)`;
  await vi.waitFor(() => expect(owner.signal.aborted).toBe(true));
}

function promptJob(auditRunId?: string) {
  const name = "generate-prompts";
  const queueName = "prompt-generation";
  const data = signJobData(queueName, name, { projectId: edge.id, auditRunId });
  return { name, queueName, data, timestamp: Date.now() - 60_000, moveToDelayed: vi.fn() } as unknown as Job;
}

it("keeps ownership throughout a manual graph enqueue even before Redis can see the job", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  edge.add.mockImplementationOnce(async () => { entered.resolve(); await release.promise; });
  const first = retryGraph(request(), context());
  try {
    await Promise.race([entered.promise, first.then(() => { throw new Error("enqueue not reached"); })]);
    expect((await retryGraph(request(), context())).status).toBe(409);
  } finally {
    release.resolve();
  }
  expect((await first).status).toBe(200);
  expect(edge.add).toHaveBeenCalledTimes(1);
  expect(await dbClient.graphIndexRun.findMany({ where: { projectId: edge.id } }))
    .toMatchObject([{ status: "PENDING" }]);
});

it("cannot reset the clone badge after its session dies during enqueue", async () => {
  await dbClient.project.update({ where: { id: edge.id }, data: { repoType: "github_pat" } });
  edge.clone.mockImplementationOnce(async () => {
    await loseSession();
    await dbClient.project.update({ where: { id: edge.id }, data: { repoStatus: "INDEXING" } });
  });
  expect((await clone(request(), context())).status).toBeGreaterThanOrEqual(400);
  expect(edge.clone).toHaveBeenCalledOnce();
  expect((await project()).repoStatus).toBe("INDEXING");
});

it("defers a generation after losing its session without writing a failure or resetting the badge", async () => {
  edge.generate.mockImplementationOnce(async () => {
    await loseSession();
    throw new Error("generation interrupted");
  });
  const job = promptJob();
  await expect(processPromptGenerationJob(job, "owner")).rejects.toThrow();
  expect(edge.generate).toHaveBeenCalledOnce();
  expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "owner");
  expect(await project()).toMatchObject({ promptGenerationStatus: "GENERATING", promptGenerationError: null });
});

it.each([true, false])("leaves a newer completed generation intact on redelivery (linked=%s)", async (linked) => {
  const job = promptJob(linked ? edge.id : undefined);
  if (linked) {
    await dbClient.auditRun.create({ data: {
      id: edge.id, projectId: edge.id, slug: edge.id, status: "CANCELED",
    } });
  }
  const completed = new Date();
  await dbClient.project.update({ where: { id: edge.id }, data: {
    promptGenerationStatus: "COMPLETED", promptsGeneratedAt: completed,
  } });
  edge.generate.mockRejectedValueOnce(new Error("old job must not reach the provider"));
  edge.missing.mockResolvedValue(true);
  await processPromptGenerationJob(job);
  expect(edge.generate).not.toHaveBeenCalled();
  expect(await project()).toMatchObject({
    promptGenerationStatus: "COMPLETED", promptsGeneratedAt: completed, promptGenerationError: null,
  });
});

it("allows a later handoff only when an active domain still needs a prompt", async () => {
  await dbClient.project.update({ where: { id: edge.id }, data: {
    promptGenerationStatus: "COMPLETED", promptsGeneratedAt: new Date(Date.now() - 120_000),
  } });
  edge.missing.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  edge.generate.mockResolvedValue({ succeeded: 1, failed: 0, errors: {} });
  await processPromptGenerationJob(promptJob());
  expect(edge.generate).not.toHaveBeenCalled();
  await processPromptGenerationJob(promptJob());
  expect(edge.generate).toHaveBeenCalledOnce();
  expect((await project()).promptGenerationStatus).toBe("COMPLETED");
});

it("does not clean up through a lost session when cancellation arrived first", async () => {
  const abort = new AbortController();
  await dbClient.project.update({ where: { id: edge.id }, data: { repoStatus: "READY" } });
  const run = await dbClient.auditRun.create({ data: { projectId: edge.id, slug: edge.id } });
  edge.index.mockImplementationOnce(async () => {
    abort.abort();
    await loseSession();
    throw abort.signal.reason;
  });
  await expect(ensureGraphFresh(edge.id, run.id, abort.signal)).rejects.toThrow();
  expect(edge.index).toHaveBeenCalledOnce();
  expect((await project()).repoStatus).toBe("INDEXING");
  expect(await dbClient.graphIndexRun.findMany({ where: { projectId: edge.id } }))
    .toMatchObject([{ status: "INDEXING" }]);
});
