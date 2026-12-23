import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { simpleGit } from "simple-git";
import { CRG_DEFAULT_TIMEOUT_MS } from "@/lib/watchdog-constants";

import { isAlive, killIfAlive, readPidFile } from "../../../integration/audit/fixtures/process-helpers";
import { scrubProcessEnv } from "../../../scrubbed-env";

const wrapperMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/graph/python-wrapper", () => ({
  runCodeReviewGraph: wrapperMock,
}));

import { indexRepo } from "@/lib/audit/graph/indexer";
import * as coChange from "@/lib/audit/graph/co-change";
import { ensureGraphStoreDir, getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { openGraphDb, getGraphMeta, setGraphMeta } from "@/lib/audit/graph/sqlite";
import * as why from "@/lib/audit/graph/why-notes";
import * as gitHead from "@/lib/repo/git-head";

const PROJECT_ID = "p1";

async function initRepoWithFiles(dir: string): Promise<string> {
  const git = simpleGit(dir, { allowConfig: ["commit.gpgsign"] });
  await git.init();
  await git.addConfig("user.email", "test@example.com", false, "local");
  await git.addConfig("user.name", "Test", false, "local");
  await git.addConfig("commit.gpgsign", "false", false, "local");
  const file = path.join(dir, "a.ts");
  await fs.writeFile(file, "// TODO: write me", "utf-8");
  await git.add(["a.ts"]);
  await git.commit("init");
  return (await git.revparse(["HEAD"])).trim();
}

/** Only ENOENT means absent: any other lstat error fails the test. */
async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

describe("indexRepo", () => {
  let tmpDir: string;
  let cloneBase: string;
  let restoreEnv: () => Promise<void>;

  beforeEach(async () => {
    // git runs as a real child process: it gets a scrubbed env.
    restoreEnv = await scrubProcessEnv();
    process.env.DATABASE_URL ??= "postgresql://test@localhost/test";
    process.env.AUTH_SECRET ??= "test-secret";
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "indexer-"));
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "indexer-base-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
    wrapperMock.mockReset();
    wrapperMock.mockResolvedValue({
      filesIndexed: 5,
      filesSkipped: 1,
      symbolsInserted: 10,
      edgesInserted: 8,
      perLanguage: { typescript: { files: 5, symbols: 10 } },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await restoreEnv();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("runs full index and writes meta keys", async () => {
    const sha = await initRepoWithFiles(tmpDir);
    const result = await indexRepo(PROJECT_ID, tmpDir);

    expect(result.indexedSha).toBe(sha);
    expect(result.skipped).toBe(false);
    expect(result.filesIndexedCount).toBe(5);
    expect(result.filesSkippedCount).toBe(1);
    expect(wrapperMock).toHaveBeenCalledOnce();

    const db = await openGraphDb(PROJECT_ID, { readOnly: true });
    expect(getGraphMeta(db, "indexed_sha")).toBe(sha);
    expect(getGraphMeta(db, "indexer_impl")).toBe("python-v1");
    expect(getGraphMeta(db, "indexed_at_iso")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    db.close();
  });

  it.each(["cancel", "error", "complete"])("publishes imported rows and the new SHA together on %s", async (outcome) => {
    const sha = await initRepoWithFiles(tmpDir);
    const db = await openGraphDb(PROJECT_ID);
    const controller = new AbortController();
    const stop = new Error("stopped after the symbol import");
    try {
      db.exec("INSERT INTO files (path) VALUES ('previous.ts')");
      setGraphMeta(db, "indexed_sha", sha);
      await fs.writeFile(path.join(tmpDir, "a.ts"), "export function next() {}");
      const git = simpleGit(tmpDir);
      await git.add("a.ts");
      await git.commit("next");
      const nextSha = (await git.revparse(["HEAD"])).trim();
      const snapshot = () => [getGraphMeta(db, "indexed_sha"), db.prepare("SELECT path FROM files").pluck().all()];
      let during;
      wrapperMock.mockImplementationOnce(async (_repo, target: typeof db) => {
        target.transaction(() => target.exec("UPDATE files SET path = 'next.ts'"))();
        during = snapshot();
        if (outcome === "cancel") controller.abort(stop);
        if (outcome === "error") throw stop;
        return { filesIndexed: 1, filesSkipped: 0, perLanguage: {} };
      });
      const run = indexRepo(PROJECT_ID, tmpDir, { incremental: true, prevSha: sha, signal: controller.signal });
      if (outcome === "complete") {
        await expect(run).resolves.toMatchObject({ indexedSha: nextSha });
        expect(snapshot()).toEqual([nextSha, ["next.ts"]]);
      } else {
        await expect(run).rejects.toBe(stop);
        expect(snapshot()).toEqual([sha, ["previous.ts"]]);
      }
      expect(during).toEqual([sha, ["previous.ts"]]);
      expect(wrapperMock.mock.calls[0][2].changedFiles).toEqual(["a.ts"]);
    } finally {
      db.close();
    }
  });

  it("writes the graph to the project's store, outside the repository", async () => {
    const sha = await initRepoWithFiles(tmpDir);

    await indexRepo(PROJECT_ID, tmpDir);

    const storeDb = path.join(cloneBase, "graphs", PROJECT_ID, "graph.sqlite");
    expect((await fs.stat(storeDb)).isFile()).toBe(true);
    expect(await exists(path.join(tmpDir, ".audit-graph"))).toBe(false);
    // The wrapper writes its own data dir from the project id, not from the repo.
    expect(wrapperMock).toHaveBeenCalledWith(
      tmpDir,
      expect.anything(),
      expect.objectContaining({ projectId: PROJECT_ID })
    );
    const db = await openGraphDb(PROJECT_ID, { readOnly: true });
    expect(getGraphMeta(db, "indexed_sha")).toBe(sha);
    db.close();
  });

  it("hands the caller's stop signal to each index phase", async () => {
    await initRepoWithFiles(tmpDir);
    const { signal } = new AbortController();
    const head = vi.spyOn(gitHead, "readRepoRootHeadSha");
    const notes = vi.spyOn(why, "indexWhyNotes");
    const changes = vi.spyOn(coChange, "indexCoChange");

    await indexRepo(PROJECT_ID, tmpDir, { signal });

    expect(head).toHaveBeenCalledWith(tmpDir, signal);
    expect(wrapperMock).toHaveBeenCalledOnce();
    expect(wrapperMock.mock.calls[0][2].signal).toBe(signal);
    expect(notes.mock.calls[0][2]?.signal).toBe(signal);
    expect(changes.mock.calls[0][2].signal).toBe(signal);
  });

  it("leaves the existing graph untouched on an already canceled full index", async () => {
    await initRepoWithFiles(tmpDir);
    await ensureGraphStoreDir(PROJECT_ID);
    const store = getGraphStoreDbPath(PROJECT_ID);
    await fs.writeFile(store, "existing graph");
    const head = vi.spyOn(gitHead, "readRepoRootHeadSha");
    const signal = AbortSignal.abort();

    const outcome = await indexRepo(PROJECT_ID, tmpDir, { signal }).catch((error) => error);
    expect(await fs.readFile(store, "utf8")).toBe("existing graph");
    expect(outcome).toBe(signal.reason);
    expect(head).not.toHaveBeenCalled();
    expect(wrapperMock).not.toHaveBeenCalled();
  });

  it("checks cancellation after reading HEAD, even if no files changed", async () => {
    const controller = new AbortController();
    vi.spyOn(gitHead, "readRepoRootHeadSha").mockImplementationOnce(async () => {
      controller.abort();
      return "same-sha";
    });
    const pending = indexRepo(PROJECT_ID, tmpDir, {
      signal: controller.signal,
      incremental: true,
      prevSha: "same-sha",
    });
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(wrapperMock).not.toHaveBeenCalled();
  });

  it("falls back to a full index for a missing previous commit", async () => {
    const sha = await initRepoWithFiles(tmpDir);
    const result = await indexRepo(PROJECT_ID, tmpDir, { incremental: true, prevSha: "missing-ref" });
    expect(result.indexedSha).toBe(sha);
    expect(wrapperMock.mock.calls[0][2].changedFiles).toBeUndefined();
  });

  it("stops an in-flight git diff without falling back to a full index", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.spyOn(gitHead, "readRepoRootHeadSha").mockResolvedValue("new-sha");
    await fs.writeFile(
      path.join(cloneBase, "git"),
      `#!/bin/sh\n[ "$1" = diff ] || exit 1\ntrap '' INT\necho $$ > diff.pid\nexec sleep 20\n`,
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", [cloneBase, process.env.PATH].join(path.delimiter));
    const controller = new AbortController();
    const outcome = indexRepo(PROJECT_ID, tmpDir, {
      signal: controller.signal,
      incremental: true,
      prevSha: "old-sha",
    }).catch((error) => error);
    const pid = await readPidFile(path.join(tmpDir, "diff.pid"));
    controller.abort();
    try {
      await expect.poll(() => isAlive(pid), { timeout: 1_500 }).toBe(false);
      expect(await outcome).toBe(controller.signal.reason);
      expect(timeout).toHaveBeenCalledWith(CRG_DEFAULT_TIMEOUT_MS);
      expect(wrapperMock).not.toHaveBeenCalled();
    } finally {
      if (isAlive(pid)) killIfAlive(pid);
      await outcome;
    }
  }, 10_000);

  it.each(["python", "notes", "changes"])("stops after %s without advancing graph metadata", async (phase) => {
    const controller = new AbortController();
    vi.spyOn(gitHead, "readRepoRootHeadSha").mockResolvedValue("new-sha");
    const notes = vi.spyOn(why, "indexWhyNotes");
    const changes = vi.spyOn(coChange, "indexCoChange");
    if (phase === "python") {
      wrapperMock.mockImplementationOnce(async () => {
        controller.abort();
        return { filesIndexed: 1, filesSkipped: 0, perLanguage: {} };
      });
    } else if (phase === "notes") {
      notes.mockImplementationOnce(async () => {
        controller.abort();
        return { filesScanned: 0, count: 0 };
      });
    } else {
      changes.mockImplementationOnce(async () => {
        controller.abort();
        return { commitsScanned: 0, pairsInserted: 0 };
      });
    }
    const outcome = await indexRepo(PROJECT_ID, tmpDir, { signal: controller.signal }).catch(
      (error: unknown) => error
    );
    expect(outcome).toBe(controller.signal.reason);
    if (phase === "python") expect(notes).not.toHaveBeenCalled();
    if (phase !== "changes") expect(changes).not.toHaveBeenCalled();
    const db = await openGraphDb(PROJECT_ID, { readOnly: true });
    try {
      expect(getGraphMeta(db, "indexed_sha")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("leaves another project's store alone when the repo commits .audit-graph as a link to it", async () => {
    // Another project's store, already indexed.
    await ensureGraphStoreDir("victim");
    const victim = await openGraphDb("victim");
    setGraphMeta(victim, "indexed_sha", "victim-sha");
    victim.close();
    const victimDb = getGraphStoreDbPath("victim");
    const victimBefore = await fs.readFile(victimDb);

    // The audited repo commits `.audit-graph` as a symlink to that store.
    await initRepoWithFiles(tmpDir);
    await fs.symlink(path.dirname(victimDb), path.join(tmpDir, ".audit-graph"));
    const git = simpleGit(tmpDir);
    await git.add([".audit-graph"]);
    await git.commit("link the graph dir");
    const sha = (await git.revparse(["HEAD"])).trim();

    await indexRepo(PROJECT_ID, tmpDir);

    expect(await fs.readFile(victimDb)).toEqual(victimBefore);
    const victimAfter = await openGraphDb("victim", { readOnly: true });
    expect(getGraphMeta(victimAfter, "indexed_sha")).toBe("victim-sha");
    victimAfter.close();
    const own = await openGraphDb(PROJECT_ID, { readOnly: true });
    expect(getGraphMeta(own, "indexed_sha")).toBe(sha);
    own.close();
    expect((await fs.lstat(path.join(tmpDir, ".audit-graph"))).isSymbolicLink()).toBe(true);
  });

  it("refuses a plain folder inside another checkout instead of indexing that checkout's HEAD", async () => {
    // A non-git working copy under the app's own checkout.
    await initRepoWithFiles(tmpDir);
    const copy = path.join(tmpDir, "repos", "fs", "p1");
    await fs.mkdir(copy, { recursive: true });
    await fs.writeFile(path.join(copy, "index.ts"), "export {};\n", "utf-8");

    await expect(indexRepo(PROJECT_ID, copy)).rejects.toThrow(/git HEAD unavailable/);
    expect(wrapperMock).not.toHaveBeenCalled();
  });

  it("incremental with matching prevSha returns early without invoking wrapper", async () => {
    const sha = await initRepoWithFiles(tmpDir);
    const result = await indexRepo(PROJECT_ID, tmpDir, { incremental: true, prevSha: sha });

    expect(result.skipped).toBe(true);
    expect(result.durationMs).toBeLessThan(500);
    expect(wrapperMock).not.toHaveBeenCalled();
  });

  it("rebuilds a store that is not a SQLite database on a full index", async () => {
    const sha = await initRepoWithFiles(tmpDir);
    await ensureGraphStoreDir(PROJECT_ID);
    await fs.writeFile(getGraphStoreDbPath(PROJECT_ID), "garbage, not sqlite", "utf-8");

    const result = await indexRepo(PROJECT_ID, tmpDir);

    expect(result.indexedSha).toBe(sha);
    const db = await openGraphDb(PROJECT_ID, { readOnly: true });
    expect(getGraphMeta(db, "indexed_sha")).toBe(sha);
    db.close();
  });

  it("propagates wrapper errors and does not advance meta", async () => {
    await initRepoWithFiles(tmpDir);
    wrapperMock.mockRejectedValueOnce(new Error("boom"));
    await expect(indexRepo(PROJECT_ID, tmpDir)).rejects.toThrow("boom");

    const db = await openGraphDb(PROJECT_ID, { readOnly: true });
    expect(getGraphMeta(db, "indexed_sha")).toBeNull();
    db.close();
  });

  it("captures filesSkippedCount from wrapper output", async () => {
    await initRepoWithFiles(tmpDir);
    wrapperMock.mockResolvedValueOnce({
      filesIndexed: 100,
      filesSkipped: 7,
      symbolsInserted: 0,
      edgesInserted: 0,
      perLanguage: {},
    });
    const result = await indexRepo(PROJECT_ID, tmpDir);
    expect(result.filesSkippedCount).toBe(7);
  });
});
