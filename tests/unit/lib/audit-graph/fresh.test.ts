import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { simpleGit } from "simple-git";

import { scrubProcessEnv } from "../../../scrubbed-env";

const prismaMock = vi.hoisted(() => ({
  project: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  graphIndexRun: {
    create: vi.fn(),
    update: vi.fn(),
  },
  $transaction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

// `resolveLocalPath` sends a filesystem project to its working copy.
// Point the copy of project "p1" at the test's temp repo. The fixtures' source
// path does not exist, so code that read the source instead of the copy fails.
const workingCopy = vi.hoisted(() => ({ path: "" }));
vi.mock("@/lib/repo/fs-working-copy", () => ({
  getFsWorkingCopyPath: (projectId: string) =>
    projectId === "p1" ? workingCopy.path : `/nonexistent/working-copy/${projectId}`,
}));
const SOURCE_PATH = "/nonexistent/source";

const indexRepoMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/graph/indexer", () => ({ indexRepo: indexRepoMock }));

import { ensureGraphFresh } from "@/lib/audit/graph/fresh";
import { ensureGraphStoreDir } from "@/lib/audit/graph/paths";
import { openGraphDb, setGraphMeta } from "@/lib/audit/graph/sqlite";

async function initRepo(dir: string): Promise<string> {
  const git = simpleGit(dir, { allowConfig: ["commit.gpgsign"] });
  await git.init();
  await git.addConfig("user.email", "test@example.com", false, "local");
  await git.addConfig("user.name", "Test", false, "local");
  await git.addConfig("commit.gpgsign", "false", false, "local");
  await fs.writeFile(path.join(dir, "x.ts"), "x", "utf-8");
  await git.add(["x.ts"]);
  await git.commit("init");
  return (await git.revparse(["HEAD"])).trim();
}

/** The project's graph store, with `indexed_sha` set unless it is null. */
async function seedStore(projectId: string, indexedSha: string | null): Promise<void> {
  await ensureGraphStoreDir(projectId);
  const db = await openGraphDb(projectId);
  if (indexedSha !== null) setGraphMeta(db, "indexed_sha", indexedSha);
  db.close();
}

const INDEX_RESULT = {
  prevSha: null,
  durationMs: 100,
  nodeCount: 5,
  edgeCount: 3,
  whyNoteCount: 1,
  coChangePairsCount: 0,
  filesIndexedCount: 4,
  filesSkippedCount: 0,
  summary: {},
  skipped: false,
};

const FAILURE_TEXT = "Graph indexing failed. The details are in the server log (run ar1).";

describe("ensureGraphFresh", () => {
  let tmpDir: string;
  let cloneBase: string;
  let restoreEnv: () => Promise<void>;

  beforeEach(async () => {
    // git runs as a real child process: it gets a scrubbed env.
    restoreEnv = await scrubProcessEnv();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "fresh-"));
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "fresh-base-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
    workingCopy.path = tmpDir;

    prismaMock.project.findFirst.mockReset();
    prismaMock.project.findUnique.mockReset();
    prismaMock.project.update.mockReset();
    prismaMock.project.updateMany.mockReset();
    prismaMock.graphIndexRun.create.mockReset();
    prismaMock.graphIndexRun.update.mockReset();
    prismaMock.$transaction.mockReset();
    indexRepoMock.mockReset();

    prismaMock.$transaction.mockImplementation((calls: unknown) =>
      typeof calls === "function" ? calls(prismaMock) : Promise.resolve(calls)
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await restoreEnv();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("returns 'skipped' when project.graphSkipped=true", async () => {
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: null,
      graphSkipped: true,
    });

    const r = await ensureGraphFresh("p1", "ar1");
    expect(r.status).toBe("skipped");
    expect(indexRepoMock).not.toHaveBeenCalled();
  });

  it("returns 'no-graph' for a plain folder inside another checkout, and does not index", async () => {
    // A non-git working copy under the app's own checkout.
    await initRepo(tmpDir);
    const copy = path.join(tmpDir, "repos", "fs", "p1");
    await fs.mkdir(copy, { recursive: true });
    await fs.writeFile(path.join(copy, "index.ts"), "export {};\n", "utf-8");
    workingCopy.path = copy;
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY_NO_GRAPH",
      lastIndexedSha: null,
      graphSkipped: false,
    });

    const r = await ensureGraphFresh("p1", "ar1");

    expect(r).toEqual({ status: "no-graph", errorMessage: "git HEAD unavailable" });
    expect(indexRepoMock).not.toHaveBeenCalled();
    expect(prismaMock.graphIndexRun.create).not.toHaveBeenCalled();
  });

  it("returns 'no-graph' when project missing", async () => {
    prismaMock.project.findFirst.mockResolvedValue(null);
    const r = await ensureGraphFresh("missing", "ar1");
    expect(r.status).toBe("no-graph");
  });

  it("returns 'fresh' when the store is current and lastIndexedSha is HEAD", async () => {
    const sha = await initRepo(tmpDir);
    await seedStore("p1", sha);

    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: sha,
      graphSkipped: false,
    });

    const r = await ensureGraphFresh("p1", "ar1");
    expect(r.status).toBe("fresh");
    expect(indexRepoMock).not.toHaveBeenCalled();
  });

  it("indexes in full when the store is missing, even with lastIndexedSha at HEAD", async () => {
    // A deploy, the retention sweep or a manual delete removed the store,
    // while the project row still names the last indexed commit.
    const sha = await initRepo(tmpDir);
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: sha,
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.graphIndexRun.create.mockResolvedValue({ id: "gr-missing" });
    indexRepoMock.mockResolvedValue({ ...INDEX_RESULT, indexedSha: sha });

    const r = await ensureGraphFresh("p1", "ar1");

    expect(r.status).toBe("indexed");
    expect(indexRepoMock).toHaveBeenCalledWith("p1", tmpDir, {
      signal: expect.any(AbortSignal),
      incremental: false,
      prevSha: null,
    });
  });

  it("indexes in full when the store has no indexed_sha (a full index that failed)", async () => {
    const sha = await initRepo(tmpDir);
    await seedStore("p1", null);
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: sha,
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.graphIndexRun.create.mockResolvedValue({ id: "gr-empty" });
    indexRepoMock.mockResolvedValue({ ...INDEX_RESULT, indexedSha: sha });

    const r = await ensureGraphFresh("p1", "ar1");

    expect(r.status).toBe("indexed");
    expect(indexRepoMock).toHaveBeenCalledWith("p1", tmpDir, {
      signal: expect.any(AbortSignal),
      incremental: false,
      prevSha: null,
    });
  });

  it("indexes in full when the store's indexed_sha is not lastIndexedSha", async () => {
    const sha = await initRepo(tmpDir);
    await seedStore("p1", "older-sha");
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: "oldsha",
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.graphIndexRun.create.mockResolvedValue({ id: "gr-behind" });
    indexRepoMock.mockResolvedValue({ ...INDEX_RESULT, indexedSha: sha });

    await ensureGraphFresh("p1", "ar1");

    expect(indexRepoMock).toHaveBeenCalledWith("p1", tmpDir, {
      signal: expect.any(AbortSignal),
      incremental: false,
      prevSha: null,
    });
  });

  it("indexes incrementally from lastIndexedSha when the store is current and HEAD moved", async () => {
    const sha = await initRepo(tmpDir);
    await seedStore("p1", "oldsha");
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: "oldsha",
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.graphIndexRun.create.mockResolvedValue({ id: "gr-incr" });
    indexRepoMock.mockResolvedValue({ ...INDEX_RESULT, indexedSha: sha, prevSha: "oldsha" });

    const r = await ensureGraphFresh("p1", "ar1");

    expect(r.status).toBe("indexed");
    expect(indexRepoMock).toHaveBeenCalledWith("p1", tmpDir, {
      signal: expect.any(AbortSignal),
      incremental: true,
      prevSha: "oldsha",
    });
  });

  it("indexes when SHA differs and writes COMPLETED GraphIndexRun", async () => {
    const sha = await initRepo(tmpDir);

    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: "oldsha",
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.graphIndexRun.create.mockResolvedValue({ id: "gr1" });
    indexRepoMock.mockResolvedValue({
      indexedSha: sha,
      prevSha: "oldsha",
      durationMs: 100,
      nodeCount: 5,
      edgeCount: 3,
      whyNoteCount: 1,
      coChangePairsCount: 0,
      filesIndexedCount: 4,
      filesSkippedCount: 0,
      summary: {},
      skipped: false,
    });

    const r = await ensureGraphFresh("p1", "ar1");
    expect(r.status).toBe("indexed");
    expect(r.graphRunId).toBe("gr1");
    expect(prismaMock.graphIndexRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          triggeredBy: "ensure-fresh",
          auditRunId: "ar1",
        }),
      })
    );
  });

  it("retries indexing when a previous graph failure left the project FAILED", async () => {
    const sha = await initRepo(tmpDir);

    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "FAILED",
      lastIndexedSha: "oldsha",
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.graphIndexRun.create.mockResolvedValue({ id: "gr-retry" });
    indexRepoMock.mockResolvedValue({
      indexedSha: sha,
      prevSha: "oldsha",
      durationMs: 100,
      nodeCount: 5,
      edgeCount: 3,
      whyNoteCount: 1,
      coChangePairsCount: 0,
      filesIndexedCount: 4,
      filesSkippedCount: 0,
      summary: {},
      skipped: false,
    });

    const r = await ensureGraphFresh("p1", "ar1");
    expect(r.status).toBe("indexed");
    expect(prismaMock.project.updateMany).toHaveBeenCalledWith({
      where: { id: "p1", repoStatus: { in: ["READY", "FAILED"] } },
      data: { repoStatus: "INDEXING" },
    });
  });

  it("returns 'failed' when indexRepo throws", async () => {
    await initRepo(tmpDir);
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: "old",
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.graphIndexRun.create.mockResolvedValue({ id: "gr2" });
    const raw = `indexer crashed at ${tmpDir}/graph.db (key sk-test1234567890abcdefghij)`;
    indexRepoMock.mockRejectedValueOnce(new Error(raw));

    const r = await ensureGraphFresh("p1", "ar1");

    // The project owner reads both rows, and the run stores the returned text.
    expect(r).toEqual({ status: "failed", graphRunId: "gr2", errorMessage: FAILURE_TEXT });
    expect(prismaMock.graphIndexRun.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "gr2" },
      data: { status: "FAILED", errorMessage: FAILURE_TEXT, completedAt: expect.any(Date) },
    });
    expect(prismaMock.project.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "p1" },
      data: { repoStatus: "FAILED", graphIndexError: FAILURE_TEXT },
    });
  });

  // An index that failed on an older version left its raw text on the project.
  it("does not hand on the raw error of the indexer that held the lock", async () => {
    await initRepo(tmpDir);
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "INDEXING",
      lastIndexedSha: "old",
      graphSkipped: false,
    });
    prismaMock.project.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.project.findUnique.mockResolvedValue({
      repoStatus: "FAILED",
      lastIndexedSha: "old",
      graphIndexError: "Traceback: /srv/repos/p1/tool.py (key sk-test1234567890abcdefghij)",
    });

    const r = await ensureGraphFresh("p1", "ar1");

    expect(r).toEqual({ status: "failed", errorMessage: FAILURE_TEXT });
  }, 10_000);

  it("rechecks a published result once without waiting under the project lock", async () => {
    await initRepo(tmpDir);
    prismaMock.project.findFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: SOURCE_PATH,
      repoStatus: "READY",
      lastIndexedSha: "old",
      graphSkipped: false,
    });
    // The conditional change to INDEXING lost a race.
    prismaMock.project.updateMany.mockResolvedValue({ count: 0 });
    // The next read sees the project READY with the new sha.
    const sha = (await simpleGit(tmpDir).revparse(["HEAD"])).trim();
    prismaMock.project.findUnique.mockResolvedValue({
      repoStatus: "READY",
      lastIndexedSha: sha,
      graphIndexError: null,
    });

    const result = await ensureGraphFresh("p1", "ar1");
    expect(result.status).toBe("fresh");
  }, 10_000);
});
