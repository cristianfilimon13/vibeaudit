import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { simpleGit } from "simple-git";
import { isAlive, killIfAlive, readPidFile } from "../../../integration/audit/fixtures/process-helpers";

import { scrubProcessEnv } from "../../../scrubbed-env";

import { indexCoChange } from "@/lib/audit/graph/co-change";
import { openGraphDb } from "@/lib/audit/graph/sqlite";

async function initRepo(dir: string): Promise<ReturnType<typeof simpleGit>> {
  const git = simpleGit(dir, { allowConfig: ["commit.gpgsign"] });
  await git.init();
  await git.addConfig("user.email", "test@example.com", false, "local");
  await git.addConfig("user.name", "Test", false, "local");
  await git.addConfig("commit.gpgsign", "false", false, "local");
  return git;
}

async function commit(
  dir: string,
  git: ReturnType<typeof simpleGit>,
  files: Record<string, string>,
  message: string
): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf-8");
  }
  await git.add(Object.keys(files));
  await git.commit(message);
}

describe("indexCoChange", () => {
  it("lets a pending cancellation interrupt a large commit before replacing stored pairs", async () => {
    const git = await initRepo(tmpDir);
    await commit(tmpDir, git, { "a.ts": "1", "b.ts": "1" }, "initial");
    const db = await openGraphDb("p1");
    const stop = new AbortController();
    const paths = Array.from({ length: 300 }, (_, i) => `file-${i}.ts`);
    const raw = async () => {
      setImmediate(() => stop.abort(new Error("stop computing pairs")));
      return ["\u0000COMMIT hash", ...paths].join("\n");
    };
    vi.resetModules();
    vi.doMock("@/lib/github/git-process", () => ({ readGitInGroup: raw }));
    try {
      await indexCoChange(tmpDir, db, { windowDays: 1, maxPairs: 20 });
      const { indexCoChange: index } = await import("@/lib/audit/graph/co-change");
      await expect(index(tmpDir, db, { windowDays: 1, maxPairs: 20, signal: stop.signal }))
        .rejects.toThrow("stop computing pairs");
      expect(db.prepare("SELECT count(*) FROM co_change").pluck().get()).toBe(1);
    } finally {
      vi.doUnmock("@/lib/github/git-process");
      vi.resetModules();
      db.close();
    }
  });

  it("propagates cancellation during git log instead of reporting a successful empty scan", async () => {
    await fs.writeFile(path.join(cloneBase, "git"),
      `#!/bin/sh\n[ "$1" = log ] || exit 1\ntrap '' INT\necho $$ > git.pid\nexec sleep 20\n`,
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", [cloneBase, process.env.PATH].join(path.delimiter));
    const db = await openGraphDb("p1");
    const stop = new AbortController();
    let pid: number | undefined;
    try {
      const pending = indexCoChange(tmpDir, db, { windowDays: 1, maxPairs: 20, signal: stop.signal });
      pid = await readPidFile(path.join(tmpDir, "git.pid"));
      stop.abort(new Error("stop reading commits"));
      await expect(pending).rejects.toThrow("stop reading commits");
      expect(isAlive(pid)).toBe(false);
    } finally {
      if (pid) killIfAlive(pid);
      db.close();
    }
  });

  let tmpDir: string;
  let cloneBase: string;
  let restoreEnv: () => Promise<void>;

  // indexCoChange and the test's own simple-git run real git: it gets no host
  // credential, no host git config or hook, and no GIT_DIR from a hook.
  beforeAll(async () => {
    restoreEnv = await scrubProcessEnv();
  });

  afterAll(async () => {
    await restoreEnv();
  });

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "co-change-"));
    // The graph store lives outside the repo, under the clone base dir.
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "co-change-base-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("returns 0 pairs on empty git repo (no commits)", async () => {
    await initRepo(tmpDir);
    const db = await openGraphDb("p1");
    const result = await indexCoChange(tmpDir, db, { windowDays: 180, maxPairs: 100 });
    expect(result.pairsInserted).toBe(0);
    db.close();
  });

  it("aggregates pairs across commits with correct counts", async () => {
    const git = await initRepo(tmpDir);
    await commit(tmpDir, git, { "a.ts": "1", "b.ts": "1" }, "c1");
    await commit(tmpDir, git, { "a.ts": "2", "b.ts": "2" }, "c2");
    await commit(tmpDir, git, { "a.ts": "3", "b.ts": "3" }, "c3");
    await commit(tmpDir, git, { "c.ts": "1" }, "c4");

    const db = await openGraphDb("p1");
    const result = await indexCoChange(tmpDir, db, { windowDays: 180, maxPairs: 100 });

    expect(result.commitsScanned).toBe(4);
    expect(result.pairsInserted).toBe(1);

    const rows = db
      .prepare<[], { count: number }>("SELECT count FROM co_change")
      .all();
    expect(rows[0]?.count).toBe(3);
    db.close();
  });

  it("caps inserted pairs at maxPairs (keeps top-N by count)", async () => {
    const git = await initRepo(tmpDir);
    await commit(tmpDir, git, { "a.ts": "1", "b.ts": "1", "c.ts": "1" }, "c1");
    await commit(tmpDir, git, { "a.ts": "2", "b.ts": "2", "c.ts": "2" }, "c2");
    await commit(tmpDir, git, { "x.ts": "1", "y.ts": "1" }, "c3");

    const db = await openGraphDb("p1");
    const result = await indexCoChange(tmpDir, db, { windowDays: 180, maxPairs: 2 });

    expect(result.pairsInserted).toBe(2);
    const counts = db.prepare<[], { count: number }>("SELECT count FROM co_change ORDER BY count DESC").all();
    expect(counts.map((r) => r.count)).toEqual([2, 2]);
    db.close();
  });

  it("re-indexing clears prior data", async () => {
    const git = await initRepo(tmpDir);
    await commit(tmpDir, git, { "a.ts": "1", "b.ts": "1" }, "c1");

    const db = await openGraphDb("p1");
    await indexCoChange(tmpDir, db, { windowDays: 180, maxPairs: 100 });
    const r1 = db.prepare("SELECT COUNT(*) as c FROM co_change").get() as { c: number };

    await indexCoChange(tmpDir, db, { windowDays: 180, maxPairs: 100 });
    const r2 = db.prepare("SELECT COUNT(*) as c FROM co_change").get() as { c: number };

    expect(r1.c).toBe(r2.c);
    db.close();
  });
});
