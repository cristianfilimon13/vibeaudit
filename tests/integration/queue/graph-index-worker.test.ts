import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const registerListener = vi.hoisted(() => vi.fn());
vi.mock("bullmq", () => ({
  DelayedError: class extends Error {},
  Worker: class {
    on = registerListener;
    close = vi.fn();
  },
}));

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
    auth: vi.fn(),
  },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

vi.mock("@/lib/github/repo-manager", () => ({
  resolveLocalPath: vi.fn().mockReturnValue("/tmp/fake-repo"),
  DiskSpaceError: class DiskSpaceError extends Error {},
}));

const ensureSafeCloneMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/ensure-safe-clone", () => ({
  ensureSafeClone: ensureSafeCloneMock,
  CloneRebuildError: class CloneRebuildError extends Error {},
}));

const indexRepoMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/graph/indexer", () => ({
  indexRepo: indexRepoMock,
}));

const cancellation = vi.hoisted(() => ({ watch: vi.fn(), stop: vi.fn() }));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: (...args: unknown[]) => cancellation.watch(...args),
}));

const repoSizeMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/graph/repo-size", () => ({
  getRepoSizeBytes: repoSizeMock,
}));

const prismaState = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  projectUpdate: vi.fn(),
  projectUpdateMany: vi.fn(),
  unfinishedRow: vi.fn(),
  graphIndexRunCreate: vi.fn(),
  graphIndexRunUpdate: vi.fn(),
  graphIndexRunUpdateMany: vi.fn(),
  transaction: vi.fn(),
  auditRunFindUnique: vi.fn(),
  auditRunUpdate: vi.fn(),
  auditRunUpdateMany: vi.fn(),
}));

const promptQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: promptQueueAdd }),
}));

const auditQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: auditQueueAdd }),
}));

// The graph-index jobs BullMQ lists. The job under test is "active" while its
// processor runs, as in BullMQ, so a test adds it here.
const indexQueueJobs = vi.hoisted(
  () => [] as { id: string; state: string; data: { projectId: string }; progress?: unknown }[]
);
const indexQueueDown = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({
    getJobs: async (states: string[]) => {
      if (indexQueueDown.error) throw indexQueueDown.error;
      return indexQueueJobs.filter((job) => states.includes(job.state));
    },
  }),
}));

// The handoff reads prompt coverage, not `promptGenerationStatus`: a status
// reset by a canceled generation says nothing about which prompts exist.
const mockNeedsPromptGeneration = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: (...a: unknown[]) => mockNeedsPromptGeneration(...a),
}));

const mockSendAutoStartFailedEmail = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: (...args: unknown[]) => mockSendAutoStartFailedEmail(...args),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => prismaState.projectFindFirst(...a),
      update: (...a: unknown[]) => prismaState.projectUpdate(...a),
      updateMany: (...a: unknown[]) => prismaState.projectUpdateMany(...a),
    },
    graphIndexRun: {
      findFirst: prismaState.unfinishedRow,
      create: (...a: unknown[]) => prismaState.graphIndexRunCreate(...a),
      update: (...a: unknown[]) => prismaState.graphIndexRunUpdate(...a),
      updateMany: (...a: unknown[]) => prismaState.graphIndexRunUpdateMany(...a),
    },
    auditRun: {
      findUnique: (...a: unknown[]) => prismaState.auditRunFindUnique(...a),
      update: (...a: unknown[]) => prismaState.auditRunUpdate(...a),
      updateMany: (...a: unknown[]) => prismaState.auditRunUpdateMany(...a),
    },
    $transaction: (...a: unknown[]) => prismaState.transaction(...a),
  },
}));

// The graph store lives under CLONE_BASE_DIR: a temp dir per test.
const envState = vi.hoisted(() => ({ cloneBase: "" }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    CLONE_BASE_DIR: envState.cloneBase,
    AUDIT_GRAPH_MAX_REPO_MB: 500,
    AUDIT_GRAPH_CONCURRENT_INDEX: 1,
    AUDIT_GRAPH_COCHANGE_WINDOW_DAYS: 180,
    AUDIT_GRAPH_COCHANGE_MAX_PAIRS: 5000,
    AUDIT_GRAPH_INDEXING_ENABLED: true,
  }),
}));

import {
  processGraphIndexJob,
  startGraphIndexWorker,
  stopGraphIndexWorker,
} from "@/lib/queue/graph-index-worker";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { openGraphDb, setGraphMeta } from "@/lib/audit/graph/sqlite";
import { CodeReviewGraphRunError } from "@/lib/audit/graph/wrapper-contract";
import { ACTIVE_AUDIT_STATUSES } from "@/lib/audit/run-statuses";

/** Seed the graph store of `projectId` with `indexed_sha`. */
async function seedStore(projectId: string, indexedSha: string): Promise<void> {
  const db = await openGraphDb(projectId);
  setGraphMeta(db, "indexed_sha", indexedSha);
  db.close();
}

const INDEX_RESULT = {
  indexedSha: "def",
  prevSha: null,
  durationMs: 200,
  nodeCount: 3,
  edgeCount: 2,
  whyNoteCount: 1,
  coChangePairsCount: 0,
  filesIndexedCount: 5,
  filesSkippedCount: 1,
  summary: { perLanguage: {} },
  skipped: false,
};

function makeJob(
  data: {
    projectId: string;
    auditRunId?: string;
    triggeredBy: "post-clone" | "manual-retry";
    graphIndexRunId?: string;
  },
  id = "job-1"
) {
  // BullMQ stores the progress on the job; `getJobs` returns it.
  const updateProgress = async (progress: unknown) => {
    const listed = indexQueueJobs.find((queued) => queued.id === id);
    if (listed) listed.progress = progress;
  };
  return { data, id, updateProgress } as unknown as Parameters<typeof processGraphIndexJob>[0];
}

beforeEach(async () => {
  envState.cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "graph-index-worker-"));
  prismaState.projectFindFirst.mockReset();
  prismaState.projectUpdate.mockReset();
  prismaState.projectUpdateMany.mockReset();
  prismaState.unfinishedRow.mockReset().mockImplementation(async ({ where }) =>
    where.id ? { id: where.id } : null
  );
  prismaState.graphIndexRunCreate.mockReset();
  prismaState.graphIndexRunUpdate.mockReset();
  prismaState.graphIndexRunUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  prismaState.transaction.mockReset();
  prismaState.auditRunFindUnique.mockReset();
  prismaState.auditRunUpdate.mockReset().mockResolvedValue({});
  prismaState.auditRunUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  ensureSafeCloneMock.mockReset().mockResolvedValue(undefined);
  indexRepoMock.mockReset();
  cancellation.stop.mockReset();
  cancellation.watch.mockReset().mockResolvedValue({
    signal: new AbortController().signal,
    stop: cancellation.stop,
  });
  repoSizeMock.mockReset();
  promptQueueAdd.mockReset();
  auditQueueAdd.mockReset();
  mockSendAutoStartFailedEmail.mockReset();
  mockNeedsPromptGeneration.mockReset().mockResolvedValue(true);
  indexQueueJobs.length = 0;
  indexQueueDown.error = null;

  prismaState.transaction.mockImplementation(runTransaction);
  prismaState.projectUpdateMany.mockResolvedValue({ count: 1 });
});

function runTransaction(calls: Promise<unknown>[] | ((client: typeof prisma) => Promise<unknown>)) {
  return typeof calls === "function" ? calls(prisma) : Promise.all(calls);
}

afterEach(async () => {
  await stopGraphIndexWorker();
  registerListener.mockClear();
  await fs.rm(envState.cloneBase, { recursive: true, force: true });
});

describe("processGraphIndexJob", () => {
  it("marks READY_NO_GRAPH when repo > cap", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(600 * 1024 * 1024);

    await processGraphIndexJob(
      makeJob({ projectId: "p1", triggeredBy: "post-clone" })
    );

    expect(indexRepoMock).not.toHaveBeenCalled();
    expect(prismaState.graphIndexRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SKIPPED" }) })
    );
  });

  it("indexes and writes COMPLETED on success", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: true,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue({
      indexedSha: "abc",
      prevSha: null,
      durationMs: 200,
      nodeCount: 3,
      edgeCount: 2,
      whyNoteCount: 1,
      coChangePairsCount: 0,
      filesIndexedCount: 5,
      filesSkippedCount: 1,
      summary: { perLanguage: {} },
      skipped: false,
    });

    await processGraphIndexJob(
      makeJob({ projectId: "p1", triggeredBy: "post-clone" })
    );

    expect(indexRepoMock).toHaveBeenCalledOnce();
    expect(indexRepoMock).toHaveBeenCalledWith("p1", "/tmp/fake-repo", {
      signal: expect.any(AbortSignal),
      incremental: false,
      prevSha: null,
    });
    expect(prismaState.transaction).toHaveBeenCalled();
    expect(promptQueueAdd).toHaveBeenCalledWith(
      "generate-prompts",
      expect.objectContaining({
        projectId: "p1",
        __sig: expect.any(String),
      })
    );
  });

  it("bails out when optimistic lock is not acquired", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.projectUpdateMany.mockResolvedValue({ count: 0 });

    await processGraphIndexJob(
      makeJob({ projectId: "p1", triggeredBy: "post-clone" })
    );

    expect(indexRepoMock).not.toHaveBeenCalled();
    expect(prismaState.graphIndexRunCreate).not.toHaveBeenCalled();
  });

  it("reuses an existing GraphIndexRun row when graphIndexRunId is passed", async () => {
    mockNeedsPromptGeneration.mockResolvedValue(false);
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: true,
      promptGenerationStatus: "COMPLETED",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunUpdate.mockResolvedValue({ id: "gr-existing" });
    indexRepoMock.mockResolvedValue({
      indexedSha: "abc",
      prevSha: null,
      durationMs: 200,
      nodeCount: 3,
      edgeCount: 2,
      whyNoteCount: 1,
      coChangePairsCount: 0,
      filesIndexedCount: 5,
      filesSkippedCount: 0,
      summary: {},
      skipped: false,
    });

    await processGraphIndexJob(
      makeJob({
        projectId: "p1",
        triggeredBy: "manual-retry",
        graphIndexRunId: "gr-existing",
      })
    );

    expect(prismaState.graphIndexRunCreate).not.toHaveBeenCalled();
    expect(prismaState.graphIndexRunUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "gr-existing", projectId: "p1" },
        data: expect.objectContaining({ status: "INDEXING" }),
      })
    );
    // Without auditRunId + prompts already COMPLETED → no successor enqueue
    // (a job without auditRunId never auto-starts a run).
    expect(auditQueueAdd).not.toHaveBeenCalled();
    expect(promptQueueAdd).not.toHaveBeenCalled();
  });

  it("with auditRunId: sets PREPARING_INDEX on entry, PREPARING_PROMPTS on success, enqueues prompt-gen with auditRunId", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue({
      indexedSha: "abc",
      prevSha: null,
      durationMs: 200,
      nodeCount: 3,
      edgeCount: 2,
      whyNoteCount: 1,
      coChangePairsCount: 0,
      filesIndexedCount: 5,
      filesSkippedCount: 0,
      summary: {},
      skipped: false,
    });

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-100", triggeredBy: "post-clone" })
    );

    expect(prismaState.auditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-100" }),
        data: expect.objectContaining({ status: "PREPARING_INDEX" }),
      })
    );
    expect(prismaState.auditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-100" }),
        data: expect.objectContaining({ status: "PREPARING_PROMPTS" }),
      })
    );
    expect(promptQueueAdd).toHaveBeenCalledWith(
      "generate-prompts",
      expect.objectContaining({
        projectId: "p1",
        auditRunId: "run-100",
        __sig: expect.any(String),
      })
    );
  });

  it("with auditRunId + prompts COMPLETED: jumps to audit (skips prompt-gen)", async () => {
    mockNeedsPromptGeneration.mockResolvedValue(false);
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "COMPLETED",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue({
      indexedSha: "abc",
      prevSha: null,
      durationMs: 200,
      nodeCount: 3,
      edgeCount: 2,
      whyNoteCount: 1,
      coChangePairsCount: 0,
      filesIndexedCount: 5,
      filesSkippedCount: 0,
      summary: {},
      skipped: false,
    });

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-200", triggeredBy: "post-clone" })
    );

    expect(auditQueueAdd).toHaveBeenCalledWith(
      "audit-run-200",
      expect.objectContaining({
        auditRunId: "run-200",
        __sig: expect.any(String),
      }),
      { jobId: "run-200" }
    );
    expect(promptQueueAdd).not.toHaveBeenCalled();
  });

  // A canceled generation resets `promptGenerationStatus` to PENDING, while the
  // prompts it had written stay. The next run must not pay to generate them again.
  it("with auditRunId + every active prompt present: jumps to audit, whatever the status says", async () => {
    mockNeedsPromptGeneration.mockResolvedValue(false);
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue(INDEX_RESULT);

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-covered", triggeredBy: "post-clone" })
    );

    expect(mockNeedsPromptGeneration).toHaveBeenCalledWith("p1");
    expect(auditQueueAdd).toHaveBeenCalledWith(
      "audit-run-covered",
      expect.objectContaining({ auditRunId: "run-covered" }),
      { jobId: "run-covered" }
    );
    expect(promptQueueAdd).not.toHaveBeenCalled();
  });

  // The reverse: a COMPLETED status from an older generation does not hide a
  // newly active domain that has no prompt yet.
  it("with auditRunId + a missing prompt: generates prompts even when the status says COMPLETED", async () => {
    mockNeedsPromptGeneration.mockResolvedValue(true);
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "COMPLETED",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue(INDEX_RESULT);

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-missing", triggeredBy: "post-clone" })
    );

    expect(promptQueueAdd).toHaveBeenCalledWith(
      "generate-prompts",
      expect.objectContaining({ projectId: "p1", auditRunId: "run-missing" })
    );
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it("with auditRunId + indexer throws: marks AuditRun FAILED with failedPhase=INDEX", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockRejectedValue(new Error("indexer boom"));

    await expect(
      processGraphIndexJob(
        makeJob({ projectId: "p1", auditRunId: "run-fail", triggeredBy: "post-clone" })
      )
    ).rejects.toThrow("indexer boom");

    expect(prismaState.auditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-fail" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "INDEX",
        }),
      })
    );
  });

  it("with auditRunId + SKIPPED (over cap): advances to PREPARING_PROMPTS", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(600 * 1024 * 1024);

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-skip", triggeredBy: "post-clone" })
    );

    expect(prismaState.auditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-skip" }),
        data: expect.objectContaining({ status: "PREPARING_PROMPTS" }),
      })
    );
    expect(promptQueueAdd).toHaveBeenCalledWith(
      "generate-prompts",
      expect.objectContaining({
        projectId: "p1",
        auditRunId: "run-skip",
        __sig: expect.any(String),
      })
    );
  });

  // The clone worker sets INDEXING and queues this job. A cancel before the job
  // starts refuses its entry transition; the worker then ends the index step by
  // putting the project back at rest, or `repoStatus` stays INDEXING for good and
  // the graph retry and skip routes refuse the project.
  it("cancel before the job starts: no index, the project goes back to READY", async () => {
    const project = { repoStatus: "INDEXING" };
    prismaState.projectUpdateMany.mockImplementation(
      async ({ where, data }: { where: { repoStatus?: unknown }; data: { repoStatus: string } }) => {
        if (typeof where.repoStatus === "string" && where.repoStatus !== project.repoStatus) {
          return { count: 0 };
        }
        project.repoStatus = data.repoStatus;
        return { count: 1 };
      }
    );
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    // The run is CANCELED: the PREPARING_INDEX entry transition matches no row.
    prismaState.auditRunUpdateMany.mockResolvedValue({ count: 0 });
    // BullMQ lists this job as active while it runs: it is not another owner.
    indexQueueJobs.push({ id: "job-1", state: "active", data: { projectId: "p1" } });

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-canceled", triggeredBy: "post-clone" })
    );

    expect(indexRepoMock).not.toHaveBeenCalled();
    expect(project.repoStatus).toBe("READY");
  });

  // A watchdog re-queue or a manual graph retry can queue a second index job of
  // the same project. That job owns INDEXING now and ends it itself.
  it("cancel before the job starts while another index job of the project waits: INDEXING stays", async () => {
    const project = { repoStatus: "INDEXING" };
    prismaState.projectUpdateMany.mockImplementation(
      async ({ where, data }: { where: { repoStatus?: unknown }; data: { repoStatus: string } }) => {
        if (typeof where.repoStatus === "string" && where.repoStatus !== project.repoStatus) {
          return { count: 0 };
        }
        project.repoStatus = data.repoStatus;
        return { count: 1 };
      }
    );
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    prismaState.auditRunUpdateMany.mockResolvedValue({ count: 0 });
    indexQueueJobs.push(
      { id: "job-1", state: "active", data: { projectId: "p1" } },
      { id: "watchdog-index", state: "waiting", data: { projectId: "p1" } }
    );

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-canceled", triggeredBy: "post-clone" })
    );

    expect(indexRepoMock).not.toHaveBeenCalled();
    expect(project.repoStatus).toBe("INDEXING");
  });

  // With AUDIT_GRAPH_CONCURRENT_INDEX above 1, two index jobs of one canceled run
  // can both be active at once. Each is refused; the second one must still see
  // that the first owns no step, or both return and INDEXING never ends.
  it("two refused index jobs of the project active at once: the last one ends INDEXING", async () => {
    const project = { repoStatus: "INDEXING" };
    prismaState.projectUpdateMany.mockImplementation(
      async ({ where, data }: { where: { repoStatus?: unknown }; data: { repoStatus: string } }) => {
        if (typeof where.repoStatus === "string" && where.repoStatus !== project.repoStatus) {
          return { count: 0 };
        }
        project.repoStatus = data.repoStatus;
        return { count: 1 };
      }
    );
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    prismaState.auditRunUpdateMany.mockResolvedValue({ count: 0 });
    indexQueueJobs.push(
      { id: "post-clone", state: "active", data: { projectId: "p1" } },
      { id: "watchdog-index", state: "active", data: { projectId: "p1" } }
    );
    const data = { projectId: "p1", auditRunId: "run-canceled", triggeredBy: "post-clone" } as const;

    // The first one still sees the second as a possible owner.
    await processGraphIndexJob(makeJob(data, "post-clone"));
    expect(project.repoStatus).toBe("INDEXING");

    // Both are still active; the second one sees that the first was refused.
    await processGraphIndexJob(makeJob(data, "watchdog-index"));

    expect(indexRepoMock).not.toHaveBeenCalled();
    expect(project.repoStatus).toBe("READY");
  });

  it("cancel before handoff: skips prompt-gen enqueue", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue({
      indexedSha: "abc",
      prevSha: null,
      durationMs: 100,
      nodeCount: 1,
      edgeCount: 1,
      whyNoteCount: 0,
      coChangePairsCount: 0,
      filesIndexedCount: 1,
      filesSkippedCount: 0,
      summary: {},
      skipped: false,
    });
    prismaState.auditRunFindUnique.mockResolvedValueOnce({ status: "CANCELED" });

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-cancel", triggeredBy: "post-clone" })
    );

    expect(promptQueueAdd).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it("cancel-race — conditional update returns count=0 on PREPARING_PROMPTS handoff, prompt-gen NOT enqueued", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue({
      indexedSha: "abc",
      prevSha: null,
      durationMs: 100,
      nodeCount: 1,
      edgeCount: 1,
      whyNoteCount: 0,
      coChangePairsCount: 0,
      filesIndexedCount: 1,
      filesSkippedCount: 0,
      summary: {},
      skipped: false,
    });
    // First updateMany (PREPARING_INDEX) applies; second (PREPARING_PROMPTS handoff)
    // simulates cancel winning the race.
    prismaState.auditRunUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await processGraphIndexJob(
      makeJob({ projectId: "p1", auditRunId: "run-race", triggeredBy: "post-clone" })
    );

    expect(indexRepoMock).toHaveBeenCalled();
    expect(promptQueueAdd).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  // A canceled run is terminal: the index heartbeat writes only while the run is
  // active, so a cancel during a long index step stops the writes on its row.
  it("heartbeat during the index step writes only on an active run", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    let finishIndex: (result: typeof INDEX_RESULT) => void = () => {};
    indexRepoMock.mockImplementation(
      () =>
        new Promise<typeof INDEX_RESULT>((resolve) => {
          finishIndex = resolve;
        })
    );

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const job = processGraphIndexJob(
        makeJob({ projectId: "p1", auditRunId: "run-hb", triggeredBy: "post-clone" })
      );
      await vi.waitFor(() => expect(indexRepoMock).toHaveBeenCalled());
      // The user cancels while the index step runs: the filtered write matches no row.
      prismaState.auditRunUpdateMany.mockResolvedValue({ count: 0 });

      await vi.advanceTimersByTimeAsync(60_000);

      expect(prismaState.auditRunUpdateMany).toHaveBeenCalledWith({
        where: { id: "run-hb", status: { in: [...ACTIVE_AUDIT_STATUSES] } },
        data: { updatedAt: expect.any(Date) },
      });
      expect(prismaState.auditRunUpdate).not.toHaveBeenCalled();

      finishIndex(INDEX_RESULT);
      await job;
    } finally {
      vi.useRealTimers();
    }
  });

  describe("cancel signal of the index step", () => {
    const { signal } = new AbortController();

    beforeEach(() => {
      prismaState.projectFindFirst.mockResolvedValue({
        id: "p1",
        repoType: "github",
        repoPath: "owner/repo",
        lastIndexedSha: null,
        autoStartFirstAudit: false,
        userId: "user-1",
        name: "Project",
      });
      repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
      prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
      cancellation.watch.mockResolvedValue({ signal, stop: cancellation.stop });
    });

    it("with auditRunId: the run's watcher signal reaches the indexer, and the watcher stops after it", async () => {
      let stoppedDuringIndex = false;
      indexRepoMock.mockImplementation(async () => {
        stoppedDuringIndex = cancellation.stop.mock.calls.length > 0;
        return INDEX_RESULT;
      });

      await processGraphIndexJob(
        makeJob({ projectId: "p1", auditRunId: "run-watch", triggeredBy: "post-clone" })
      );

      expect(cancellation.watch).toHaveBeenCalledExactlyOnceWith("run-watch");
      expect(indexRepoMock).toHaveBeenCalledOnce();
      expect(indexRepoMock.mock.calls[0][2].signal.aborted).toBe(false);
      expect(stoppedDuringIndex).toBe(false);
      expect(cancellation.stop).toHaveBeenCalledOnce();
    });

    it("stops the watcher when the indexer throws", async () => {
      indexRepoMock.mockRejectedValue(new Error("indexer boom"));

      await expect(
        processGraphIndexJob(
          makeJob({ projectId: "p1", auditRunId: "run-watch", triggeredBy: "post-clone" })
        )
      ).rejects.toThrow("indexer boom");

      expect(cancellation.stop).toHaveBeenCalledOnce();
    });

    it("without auditRunId: still enforces the time limit and session loss", async () => {
      indexRepoMock.mockResolvedValue(INDEX_RESULT);

      await processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "manual-retry" }));

      expect(cancellation.watch).not.toHaveBeenCalled();
      expect(indexRepoMock.mock.calls[0][2].signal).toBeInstanceOf(AbortSignal);
    });
  });

  // The failure effects (project and index FAILED, the email, the failed job)
  // belong to a run that this job really moved to FAILED. The fakes below apply
  // each write to a row, so the tests read what the user is left with.
  describe("a run that ends while its index step runs", () => {
    let run: { status: string };
    let triggeredBy: string;
    let project: { repoStatus: string };
    let index: { status: string; completedAt?: Date | null } | null;
    let canceled: AbortController;

    const RUN_FAILURE_TEXT =
      "Graph indexing failed. The details are in the server log (run run-1).";

    const allows = (filter: unknown, status: string) =>
      filter === undefined ||
      filter === status ||
      (filter as { in?: string[] }).in?.includes(status) === true;
    type Write = { where: Record<string, unknown>; data: Record<string, unknown> };
    const conditionalWrite =
      (row: () => object | null, statusField: string) =>
      async ({ where, data }: Write) => {
        const target = row() as Record<string, string> | null;
        if (!target || !allows(where[statusField], target[statusField])) return { count: 0 };
        Object.assign(target, data);
        return { count: 1 };
      };

    const runJob = () =>
      processGraphIndexJob(
        makeJob({ projectId: "p1", auditRunId: "run-1", triggeredBy: "post-clone" })
      );
    /** The cancel route writes CANCELED; the watcher of the job then sees it. */
    const cancelRun = () => {
      run.status = "CANCELED";
      canceled.abort();
    };
    const expectNoFailureEffects = () => {
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
      expect(promptQueueAdd).not.toHaveBeenCalled();
      expect(auditQueueAdd).not.toHaveBeenCalled();
      expect(cancellation.stop).toHaveBeenCalledOnce();
    };

    beforeEach(() => {
      run = { status: "PREPARING_INDEX" };
      triggeredBy = "auto_first_run";
      project = { repoStatus: "INDEXING" };
      index = null;
      canceled = new AbortController();
      vi.mocked(log.error).mockClear();

      prismaState.projectFindFirst.mockResolvedValue({
        id: "p1",
        repoType: "github",
        repoPath: "owner/repo",
        lastIndexedSha: null,
        autoStartFirstAudit: true,
        userId: "user-1",
        name: "Project",
      });
      prismaState.auditRunUpdateMany.mockImplementation(conditionalWrite(() => run, "status"));
      prismaState.auditRunFindUnique.mockImplementation(async () => ({ ...run, triggeredBy }));
      prismaState.projectUpdateMany.mockImplementation(
        conditionalWrite(() => project, "repoStatus")
      );
      prismaState.projectUpdate.mockImplementation(async ({ data }: Write) =>
        Object.assign(project, data)
      );
      prismaState.graphIndexRunCreate.mockImplementation(async ({ data }: Write) => {
        index = { ...data } as typeof index;
        return { id: "gr1" };
      });
      prismaState.graphIndexRunUpdate.mockImplementation(async ({ data }: Write) => {
        index = { ...index, ...data } as typeof index;
        return { id: "gr1" };
      });
      prismaState.graphIndexRunUpdateMany.mockImplementation(
        conditionalWrite(() => index, "status")
      );
      repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
      cancellation.watch.mockResolvedValue({
        signal: canceled.signal,
        stop: cancellation.stop,
      });
      indexQueueJobs.push({ id: "job-1", state: "active", data: { projectId: "p1" } });
    });

    // The stop can leave the step as the error of the process it killed.
    it.each([
      ["the cancel error", new AuditCanceledError()],
      ["the error of the killed process", new Error("git was killed")],
    ])("cancel during the index step (%s): ends at rest, no failure", async (_name, error) => {
      indexRepoMock.mockImplementation(async () => {
        cancelRun();
        throw error;
      });

      await runJob();

      expect(run).toEqual({ status: "CANCELED", failedPhase: null, errorMessage: null });
      expect(project.repoStatus).toBe("READY");
      expect(index).toMatchObject({ status: "SKIPPED", completedAt: expect.any(Date) });
      // A cancel is not a failure: the worker does not even try FAILED.
      expect(prismaState.auditRunUpdateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) })
      );
      expectNoFailureEffects();
    });

    // The watcher polls, so a real error can come first. The run row decides.
    // FAILED is the watchdog, which gave up on the run.
    it.each(["CANCELED", "FAILED"])(
      "an index error after the run became %s: the run keeps its status, no failure",
      async (status) => {
        indexRepoMock.mockImplementation(async () => {
          run.status = status;
          throw new Error("indexer boom");
        });

        await runJob();

        expect(run).toEqual({ status, failedPhase: null, errorMessage: null });
        expect(project).toEqual({ repoStatus: "READY", graphIndexError: null });
        expect(index).toMatchObject({ status: "SKIPPED", completedAt: expect.any(Date) });
        expectNoFailureEffects();
      }
    );

    it("an index error on a live run: run, project and index FAILED, one email, the job fails", async () => {
      indexRepoMock.mockRejectedValue(new Error("indexer boom"));

      await expect(runJob()).rejects.toThrow("indexer boom");

      expect(run).toMatchObject({
        status: "FAILED",
        failedPhase: "INDEX",
        errorMessage: RUN_FAILURE_TEXT,
      });
      expect(project).toEqual({ repoStatus: "FAILED", graphIndexError: RUN_FAILURE_TEXT });
      expect(index).toMatchObject({ status: "FAILED", errorMessage: RUN_FAILURE_TEXT });
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledOnce();
    });

    // The project owner reads these three rows and the email. With open sign-up
    // the owner is not the operator.
    it("an index error with a traceback, a path and a key: the owner gets none, the log gets the cause", async () => {
      const traceback = [
        "Traceback (most recent call last):",
        '  File "/srv/repos/p1/tool.py", line 3, in main',
        "ValueError: bad key sk-test1234567890abcdefghij",
      ].join("\n");
      indexRepoMock.mockRejectedValue(
        new CodeReviewGraphRunError(
          "code-review-graph produced no graph at /srv/repos/p1/graph.db",
          1,
          traceback
        )
      );

      await expect(runJob()).rejects.toThrow("produced no graph");

      expect(index).toMatchObject({ status: "FAILED", errorMessage: RUN_FAILURE_TEXT });
      expect(project).toEqual({ repoStatus: "FAILED", graphIndexError: RUN_FAILURE_TEXT });
      expect(run).toMatchObject({ status: "FAILED", errorMessage: RUN_FAILURE_TEXT });
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "graph_failed", errorMessage: RUN_FAILURE_TEXT })
      );
      expect(log.error).toHaveBeenCalledWith(
        "[GraphIndexWorker] failure",
        expect.objectContaining({
          error: expect.stringMatching(/\/srv\/repos\/p1\/graph\.db[\s\S]*Traceback/),
        })
      );
    });

    // No run, so nothing can cancel it: whatever the indexer throws is a failure.
    it("a manual re-index keeps its failure, whatever the error is", async () => {
      index = { status: "PENDING" };
      prismaState.unfinishedRow.mockResolvedValueOnce({ id: "gr1" }).mockResolvedValueOnce(null);
      indexRepoMock.mockRejectedValue(new AuditCanceledError("stopped"));

      await expect(
        processGraphIndexJob(
          makeJob({ projectId: "p1", triggeredBy: "manual-retry", graphIndexRunId: "gr1" })
        )
      ).rejects.toThrow("stopped");

      expect(project.repoStatus).toBe("FAILED");
      expect(index).toMatchObject({ status: "FAILED" });
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
      expect(prismaState.auditRunUpdateMany).not.toHaveBeenCalled();
    });

    it("a manual graph retry never starts the legacy prompt chain", async () => {
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
      await processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "manual-retry" }));
      expect(index).toMatchObject({ status: "COMPLETED" });
      expect(promptQueueAdd).not.toHaveBeenCalled();
    });

    it("a post-clone index after an earlier run never starts the legacy prompt chain", async () => {
      const row = await prismaState.projectFindFirst();
      prismaState.projectFindFirst.mockResolvedValueOnce({ ...row, auditRuns: [{ id: "earlier" }] });
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
      await processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "post-clone" }));
      expect(index).toMatchObject({ status: "COMPLETED" });
      expect(promptQueueAdd).not.toHaveBeenCalled();
    });

    it("a manual run on an auto-start project sends no first-audit email on an index error", async () => {
      triggeredBy = "manual";
      indexRepoMock.mockRejectedValue(new Error("index failed"));
      await expect(runJob()).rejects.toThrow("index failed");
      expect(run).toMatchObject({ status: "FAILED", failedPhase: "INDEX" });
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    });

    it("cancel while another index job of the project waits: INDEXING stays for that job", async () => {
      indexQueueJobs.push({ id: "manual-index", state: "waiting", data: { projectId: "p1" } });
      indexRepoMock.mockImplementation(async () => {
        cancelRun();
        throw new AuditCanceledError();
      });

      await runJob();

      expect(project.repoStatus).toBe("INDEXING");
      expect(index).toMatchObject({ status: "SKIPPED" });
      expectNoFailureEffects();
    });

    // With AUDIT_GRAPH_CONCURRENT_INDEX above 1, a second job of the canceled run
    // can be refused while the first one still stops. The first sees the second as
    // a possible owner, so the second must see that the first owns no step.
    it("a stopped job and a refused job active at once: the last one ends INDEXING", async () => {
      indexRepoMock.mockImplementation(async () => {
        indexQueueJobs.push({ id: "watchdog-index", state: "active", data: { projectId: "p1" } });
        cancelRun();
        throw new AuditCanceledError();
      });

      await runJob();
      expect(project.repoStatus).toBe("INDEXING");

      await processGraphIndexJob(
        makeJob(
          { projectId: "p1", auditRunId: "run-1", triggeredBy: "post-clone" },
          "watchdog-index"
        )
      );
      expect(project.repoStatus).toBe("READY");
    });

    it("a cleanup error after a cancel is logged, and is not a failure of the run", async () => {
      indexRepoMock.mockImplementation(async () => {
        cancelRun();
        indexQueueDown.error = new Error("redis down");
        throw new AuditCanceledError();
      });

      await runJob();

      expect(run.status).toBe("CANCELED");
      expect(project.repoStatus).toBe("INDEXING");
      expect(index).toMatchObject({ status: "SKIPPED" });
      expect(log.error).toHaveBeenCalledExactlyOnceWith(
        "[GraphIndexWorker] cancel cleanup failed",
        { projectId: "p1", auditRunId: "run-1", error: "redis down" }
      );
      expectNoFailureEffects();
    });

    it("stops the rebuild of an old clone with the run before the first read", async () => {
      ensureSafeCloneMock.mockImplementation(async (_project, signal?: AbortSignal) => {
        cancelRun();
        signal?.throwIfAborted();
      });

      await runJob();

      expect(cancellation.watch).toHaveBeenCalledOnce();
      expect(ensureSafeCloneMock.mock.calls[0][1].aborted).toBe(true);
      expect(repoSizeMock).not.toHaveBeenCalled();
      expect(run.status).toBe("CANCELED");
      expect(project.repoStatus).toBe("READY");
      expect(index).toBeNull();
      expectNoFailureEffects();
    });

    it("an old clone that cannot be rebuilt on a canceled run: at rest, no index row, no failure", async () => {
      ensureSafeCloneMock.mockImplementation(async () => {
        run.status = "CANCELED";
        throw new Error("rebuild failed");
      });

      await runJob();

      expect(run.status).toBe("CANCELED");
      expect(project.repoStatus).toBe("READY");
      expect(index).toBeNull();
      expect(indexRepoMock).not.toHaveBeenCalled();
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    });

    it.each([true, false])("bounds preparation and indexing by one deadline (run: %s)", async (hasRun) => {
      vi.useFakeTimers();
      try {
        repoSizeMock.mockImplementation(async () => {
          await vi.advanceTimersByTimeAsync(8 * 60_000);
          return 10;
        });
        indexRepoMock.mockImplementation(async (_id, _path, { signal }) => {
          expect(signal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(12 * 60_000 - 1);
          expect(signal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          if (signal.aborted) throw new AuditCanceledError();
          return INDEX_RESULT;
        });
        const job = hasRun ? runJob() : processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "manual-retry" }));
        await expect(job).rejects.toThrow("Graph indexing exceeded");
        if (hasRun) expect(run).toMatchObject({ status: "FAILED", failedPhase: "INDEX" });
        expect(index).toMatchObject({ status: "FAILED" });
        expect(project.repoStatus).toBe("FAILED");
        expect(promptQueueAdd).not.toHaveBeenCalled();
        expect(auditQueueAdd).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    async function rollBackIndexFailure(onRollback?: () => void) {
      startGraphIndexWorker();
      const failedListener = registerListener.mock.calls.find(([name]) => name === "failed")![1];
      const job = Object.assign(
        makeJob({ projectId: "p1", auditRunId: "run-1", triggeredBy: "post-clone" }),
        { attemptsMade: 0, opts: { attempts: 1 } }
      );
      indexRepoMock.mockRejectedValue(new Error("index failed"));
      // Only writes via the transaction client roll back. A separate update
      // of the run would make the next worker refuse the unfinished job.
      prismaState.transaction.mockImplementationOnce(async (calls) => {
        if (typeof calls !== "function") return runTransaction(calls);
        const pending = { ...run };
        return calls({
          ...prisma,
          auditRun: { updateMany: conditionalWrite(() => pending, "status") },
        });
      });
      prismaState.graphIndexRunUpdate.mockImplementationOnce(async () => {
        expect(run.status).toBe("PREPARING_INDEX");
        expect(project.repoStatus).toBe("INDEXING");
        expect(index).toMatchObject({ status: "INDEXING" });
        expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
        onRollback?.();
        throw new Error("write failed");
      });
      const error = await processGraphIndexJob(job).catch((error: unknown) => error);
      job.attemptsMade = 1;
      return { error, failed: () => failedListener(job, error) };
    }

    it("retries the rolled-back failure before releasing the session, including the original index row", async () => {
      const { error } = await rollBackIndexFailure();
      expect(error).toMatchObject({ message: "index failed" });
      expect(run).toMatchObject({ status: "FAILED", failedPhase: "INDEX", errorMessage: RUN_FAILURE_TEXT });
      expect(index).toMatchObject({ status: "FAILED", errorMessage: RUN_FAILURE_TEXT });
      expect(prismaState.graphIndexRunCreate).toHaveBeenCalledOnce();
      expect(project).toEqual({ repoStatus: "FAILED", graphIndexError: RUN_FAILURE_TEXT });
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "graph_failed", errorMessage: RUN_FAILURE_TEXT })
      );
    });

    it("a cancel between rollback and retry closes the index without failure effects", async () => {
      const { error } = await rollBackIndexFailure(() => { run.status = "CANCELED"; });
      expect(error).toBeUndefined();
      expect(run.status).toBe("CANCELED");
      expect(index).toMatchObject({ status: "SKIPPED" });
      expect(project.repoStatus).toBe("READY");
      expectNoFailureEffects();
    });

    it("bounds a stalled handoff without undoing the committed index", async () => {
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
      mockNeedsPromptGeneration.mockResolvedValueOnce(true);
      promptQueueAdd.mockReturnValueOnce(new Promise(() => {}));
      vi.useFakeTimers();
      try {
        const done = expect(runJob()).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(5_000);
        await done;
        expect(run).toMatchObject({ status: "FAILED", failedPhase: "PROMPTS" });
        expect(index).toMatchObject({ status: "COMPLETED" });
        expect(project.repoStatus).toBe("READY");
      } finally {
        vi.useRealTimers();
      }
    }, 2_000);

    it("logs a second write failure and leaves all three rows recoverable together", async () => {
      const { failed } = await rollBackIndexFailure(() => {
        prismaState.transaction.mockRejectedValueOnce(new Error("database unavailable"));
      });
      await failed();
      expect(run.status).toBe("PREPARING_INDEX");
      expect(index).toMatchObject({ status: "INDEXING" });
      expect(project.repoStatus).toBe("INDEXING");
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledWith(
        "[GraphIndexWorker] dead-letter handling failed",
        expect.objectContaining({ error: "database unavailable" })
      );
    });

    it.each([
      { overCap: false, failedPhase: "PROMPTS" },
      { overCap: true, failedPhase: "PROMPTS" },
      { overCap: false, failedPhase: "AUDIT" },
      { overCap: true, failedPhase: "AUDIT" },
    ])("keeps a committed index on $failedPhase enqueue failure (over cap $overCap)", async ({ overCap, failedPhase }) => {
      if (overCap) repoSizeMock.mockResolvedValue(600 * 1024 * 1024);
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
      mockNeedsPromptGeneration.mockResolvedValueOnce(failedPhase === "PROMPTS");
      const queue = failedPhase === "PROMPTS" ? promptQueueAdd : auditQueueAdd;
      queue.mockRejectedValue(new Error("redis down"));
      await expect(runJob()).rejects.toThrow("redis down");
      expect(run).toMatchObject({ status: "FAILED", failedPhase, errorMessage: expect.stringContaining("run-1") });
      expect(index).toMatchObject({ status: overCap ? "SKIPPED" : "COMPLETED" });
      expect(prismaState.graphIndexRunCreate).toHaveBeenCalledOnce();
      expect(project.repoStatus).toBe(overCap ? "READY_NO_GRAPH" : "READY");
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledExactlyOnceWith({
        userId: "user-1",
        projectId: "p1",
        projectName: "Project",
        reason: "launch_failed",
        errorMessage: "Audit launch failed. The details are in the server log (run run-1).",
      });
    });

    it.each([false, true])("notifies the owner of a legacy handoff failure (over cap %s)", async (overCap) => {
      if (overCap) repoSizeMock.mockResolvedValue(600 * 1024 * 1024);
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
      promptQueueAdd.mockRejectedValue(new Error("redis down"));
      mockSendAutoStartFailedEmail.mockRejectedValueOnce(new Error("mail unavailable"));

      await expect(processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "post-clone" })))
        .rejects.toThrow("redis down");

      expect(index).toMatchObject({ status: overCap ? "SKIPPED" : "COMPLETED" });
      expect(project.repoStatus).toBe(overCap ? "READY_NO_GRAPH" : "READY");
      expect(prismaState.auditRunUpdateMany).not.toHaveBeenCalled();
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledExactlyOnceWith({
        userId: "user-1",
        projectId: "p1",
        projectName: "Project",
        reason: "launch_failed",
        errorMessage: "Audit launch failed. The details are in the server log (project p1).",
      });
    });

    it("does not send a first-audit email for a manually started audit on an auto-start project", async () => {
      triggeredBy = "manual";
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
      mockNeedsPromptGeneration.mockResolvedValueOnce(false);
      auditQueueAdd.mockRejectedValueOnce(new Error("redis down"));
      await expect(runJob()).rejects.toThrow("redis down");
      expect(run.status).toBe("FAILED");
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    });

    it("gives the size walk the run's signal and stops without recording a failure", async () => {
      repoSizeMock.mockImplementation(async (_dir, signal) => {
        cancelRun();
        signal?.throwIfAborted();
        return 0;
      });
      await runJob();
      expect(repoSizeMock).toHaveBeenCalledWith("/tmp/fake-repo", expect.objectContaining({ aborted: true }));
      expect(indexRepoMock).not.toHaveBeenCalled();
      expect(run.status).toBe("CANCELED");
      expectNoFailureEffects();
    });

    it("a handoff error on a canceled run: the finished index stays COMPLETED", async () => {
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
      promptQueueAdd.mockImplementation(async () => {
        run.status = "CANCELED";
        throw new Error("redis down");
      });

      await runJob();

      expect(run.status).toBe("CANCELED");
      expect(project).toMatchObject({ repoStatus: "READY", lastIndexedSha: "def" });
      expect(index).toMatchObject({ status: "COMPLETED", indexedSha: "def" });
      expect(mockSendAutoStartFailedEmail).not.toHaveBeenCalled();
    });
  });

  it("marks FAILED on indexer throw", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github",
      repoPath: "owner/repo",
      lastIndexedSha: null,
      autoStartFirstAudit: true,
      promptGenerationStatus: "PENDING",
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
    prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockRejectedValue(new Error("boom"));

    await expect(
      processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "post-clone" }))
    ).rejects.toThrow("boom");

    // 1st transaction is the failure-path update
    expect(prismaState.transaction).toHaveBeenCalled();
    expect(mockSendAutoStartFailedEmail).toHaveBeenCalled();
  });

  // The size check is the first read of the clone, and it runs before the job
  // has a GraphIndexRun row of its own.
  describe("an old clone that cannot be rebuilt", () => {
    const runFailureText =
      "Graph indexing failed. The details are in the server log (run run-old).";
    const projectFailureText =
      "Graph indexing failed. The details are in the server log (project p1).";
    const project = {
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/acme/widgets",
      lastIndexedSha: null,
      autoStartFirstAudit: true,
      userId: "user-1",
      name: "Project",
    };

    beforeEach(() => {
      prismaState.projectFindFirst.mockResolvedValue(project);
      ensureSafeCloneMock.mockRejectedValue(new Error("rebuild failed"));
    });

    it("fails the run and the project with the reason, and reads nothing", async () => {
      prismaState.auditRunFindUnique.mockResolvedValue({ triggeredBy: "auto_first_run" });
      await expect(
        processGraphIndexJob(
          makeJob({ projectId: "p1", auditRunId: "run-old", triggeredBy: "post-clone" })
        )
      ).rejects.toThrow("rebuild failed");

      expect(ensureSafeCloneMock).toHaveBeenCalledExactlyOnceWith(project, expect.any(AbortSignal));
      expect(repoSizeMock).not.toHaveBeenCalled();
      expect(indexRepoMock).not.toHaveBeenCalled();
      expect(prismaState.graphIndexRunCreate).toHaveBeenCalledExactlyOnceWith({
        data: {
          projectId: "p1",
          auditRunId: "run-old",
          triggeredBy: "post-clone",
          status: "FAILED",
          errorMessage: runFailureText,
          completedAt: expect.any(Date),
        },
      });
      // FAILED sends the next launch through the clone phase, which clones again.
      expect(prismaState.projectUpdate).toHaveBeenCalledExactlyOnceWith({
        where: { id: "p1" },
        data: { repoStatus: "FAILED", graphIndexError: runFailureText },
      });
      expect(prismaState.auditRunUpdateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: "FAILED",
            failedPhase: "INDEX",
            errorMessage: runFailureText,
          }),
        })
      );
      expect(mockSendAutoStartFailedEmail).toHaveBeenCalledOnce();
    });

    it("ends the index run that a manual retry created", async () => {
      prismaState.unfinishedRow.mockResolvedValueOnce({ id: "gr-existing" }).mockResolvedValueOnce(null);
      await expect(
        processGraphIndexJob(
          makeJob({ projectId: "p1", triggeredBy: "manual-retry", graphIndexRunId: "gr-existing" })
        )
      ).rejects.toThrow("rebuild failed");

      expect(prismaState.graphIndexRunCreate).not.toHaveBeenCalled();
      expect(prismaState.graphIndexRunUpdate).toHaveBeenCalledExactlyOnceWith({
        where: { id: "gr-existing", projectId: "p1" },
        data: {
          status: "FAILED",
          errorMessage: projectFailureText,
          completedAt: expect.any(Date),
        },
      });
    });
  });

  it("heartbeat keeps the run fresh while an old clone is rebuilt", async () => {
    prismaState.projectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/acme/widgets",
      lastIndexedSha: null,
      autoStartFirstAudit: false,
      userId: "user-1",
      name: "Project",
    });
    repoSizeMock.mockResolvedValue(600 * 1024 * 1024);
    let finishRebuild: () => void = () => {};
    ensureSafeCloneMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishRebuild = resolve;
        })
    );
    const heartbeats = () =>
      prismaState.auditRunUpdateMany.mock.calls.filter(
        ([args]) => Object.keys(args.data).join() === "updatedAt"
      ).length;

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const job = processGraphIndexJob(
        makeJob({ projectId: "p1", auditRunId: "run-hb", triggeredBy: "post-clone" })
      );
      await vi.waitFor(() => expect(ensureSafeCloneMock).toHaveBeenCalled());

      await vi.advanceTimersByTimeAsync(60_000);
      expect(heartbeats()).toBe(1);

      finishRebuild();
      await job;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(heartbeats()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("graph store rule", () => {
    function projectIndexedAt(lastIndexedSha: string) {
      return {
        id: "p1",
        repoType: "github",
        repoPath: "owner/repo",
        lastIndexedSha,
        autoStartFirstAudit: false,
        promptGenerationStatus: "COMPLETED",
        userId: "user-1",
        name: "Project",
      };
    }

    beforeEach(() => {
      repoSizeMock.mockResolvedValue(10 * 1024 * 1024);
      prismaState.graphIndexRunCreate.mockResolvedValue({ id: "gr1" });
      indexRepoMock.mockResolvedValue(INDEX_RESULT);
    });

    it("indexes in full when the store is missing, even with lastIndexedSha set", async () => {
      prismaState.projectFindFirst.mockResolvedValue(projectIndexedAt("abc"));

      await processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "manual-retry" }));

      expect(indexRepoMock).toHaveBeenCalledWith("p1", "/tmp/fake-repo", {
        signal: expect.any(AbortSignal),
        incremental: false,
        prevSha: null,
      });
    });

    it("indexes in full when the store is behind lastIndexedSha", async () => {
      await seedStore("p1", "older");
      prismaState.projectFindFirst.mockResolvedValue(projectIndexedAt("abc"));

      await processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "manual-retry" }));

      expect(indexRepoMock).toHaveBeenCalledWith("p1", "/tmp/fake-repo", {
        signal: expect.any(AbortSignal),
        incremental: false,
        prevSha: null,
      });
    });

    it("indexes incrementally from lastIndexedSha when the store is current", async () => {
      await seedStore("p1", "abc");
      prismaState.projectFindFirst.mockResolvedValue(projectIndexedAt("abc"));

      await processGraphIndexJob(makeJob({ projectId: "p1", triggeredBy: "manual-retry" }));

      expect(indexRepoMock).toHaveBeenCalledWith("p1", "/tmp/fake-repo", {
        signal: expect.any(AbortSignal),
        incremental: true,
        prevSha: "abc",
      });
    });
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));

it("never reopens a completed or failed manual retry on a late delivery", async () => {
  const job = makeJob({ projectId: "p1", triggeredBy: "manual-retry", graphIndexRunId: "stale" });
  prismaState.unfinishedRow.mockResolvedValue(null);
  await processGraphIndexJob(job);
  expect(prismaState.unfinishedRow).toHaveBeenCalledWith({
    where: { id: "stale", projectId: "p1", triggeredBy: "manual-retry", status: { in: ["PENDING", "INDEXING"] } },
    select: { id: true },
  });
  expect(prismaState.graphIndexRunUpdateMany).not.toHaveBeenCalled();
  expect(prismaState.projectUpdateMany).not.toHaveBeenCalled();
  expect(ensureSafeCloneMock).not.toHaveBeenCalled();
});

it("keeps a pending manual retry queued if its session fails before setup", async () => {
  const moveToDelayed = vi.fn();
  const job = Object.assign(makeJob({ projectId: "p1", triggeredBy: "manual-retry", graphIndexRunId: "pending" }), { moveToDelayed });
  prismaState.projectFindFirst.mockRejectedValue(new Error("connection lost"));
  await expect(processGraphIndexJob(job, "token")).rejects.toThrow();
  expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "token");
  expect(ensureSafeCloneMock).not.toHaveBeenCalled();
});

it("bounds a stalled progress update when the run was canceled at entry", async () => {
  prismaState.projectFindFirst.mockResolvedValue({ id: "p1" });
  prismaState.auditRunUpdateMany.mockResolvedValue({ count: 0 });
  const job = makeJob({ projectId: "p1", auditRunId: "run1", triggeredBy: "post-clone" });
  job.updateProgress = () => new Promise(() => {});
  vi.useFakeTimers();
  try {
    const done = expect(processGraphIndexJob(job)).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(indexRepoMock).not.toHaveBeenCalled();
    expect(prismaState.projectUpdateMany).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
}, 2_000);

it.each(["post-clone", "manual-retry"] as const)("resumes only the interrupted %s row for this project and run", async (triggeredBy) => {
  prismaState.unfinishedRow.mockResolvedValueOnce({ id: "interrupted" });
  prismaState.projectFindFirst.mockResolvedValue({
    id: "p1", repoType: "github_pat", lastIndexedSha: null, autoStartFirstAudit: false,
  });
  prismaState.graphIndexRunUpdate.mockResolvedValue({ id: "interrupted" });
  repoSizeMock.mockResolvedValue(100);
  indexRepoMock.mockResolvedValue(INDEX_RESULT);
  await processGraphIndexJob(makeJob({ projectId: "p1", auditRunId: "run1", triggeredBy }));
  expect(prismaState.unfinishedRow).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      projectId: "p1",
      auditRunId: "run1",
      triggeredBy: { in: ["post-clone", "manual-retry"] },
      status: "INDEXING",
    },
  }));
  expect(prismaState.graphIndexRunCreate).not.toHaveBeenCalled();
  expect(prismaState.graphIndexRunUpdate).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: "interrupted", projectId: "p1" },
    data: expect.objectContaining({ status: "COMPLETED" }),
  }));
});
