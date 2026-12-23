import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Database from "better-sqlite3";

import { AuditCanceledError, CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import * as cliProcess from "@/lib/audit/cli-process";
import {
  getCrgDataDir,
  getCrgDbPath,
  importCrgIntoTarget,
  runCodeReviewGraph,
} from "@/lib/audit/graph/python-wrapper";
import { openGraphDb } from "@/lib/audit/graph/sqlite";
import {
  CodeReviewGraphMissingError,
  CodeReviewGraphRunError,
} from "@/lib/audit/graph/wrapper-contract";

import { isAlive } from "../../../integration/audit/fixtures/process-helpers";
import { scrubProcessEnv } from "../../../scrubbed-env";

const { CliOutputTooLargeError } = cliProcess;

function seedCrgDb(crgDbPath: string): void {
  const db = new Database(crgDbPath);
  db.exec(`
    CREATE TABLE nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      qualified_name TEXT NOT NULL UNIQUE,
      file_path TEXT NOT NULL,
      line_start INTEGER,
      line_end INTEGER,
      language TEXT,
      parent_name TEXT,
      params TEXT,
      return_type TEXT,
      modifiers TEXT,
      is_test INTEGER DEFAULT 0,
      file_hash TEXT,
      extra TEXT DEFAULT '{}',
      updated_at REAL NOT NULL
    );
    CREATE TABLE edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      source_qualified TEXT NOT NULL,
      target_qualified TEXT NOT NULL,
      file_path TEXT NOT NULL,
      line INTEGER DEFAULT 0,
      extra TEXT DEFAULT '{}',
      confidence REAL DEFAULT 1.0,
      confidence_tier TEXT DEFAULT 'EXTRACTED',
      updated_at REAL NOT NULL
    );
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  const insertNode = db.prepare(
    `INSERT INTO nodes (kind, name, qualified_name, file_path, line_start, line_end, language, is_test, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertNode.run("File", "auth.ts", "src/auth.ts", "src/auth.ts", null, null, "typescript", 0, 0);
  insertNode.run("File", "auth.test.ts", "tests/auth.test.ts", "tests/auth.test.ts", null, null, "typescript", 1, 0);
  insertNode.run("Function", "login", "src/auth.ts::login", "src/auth.ts", 10, 30, "typescript", 0, 0);
  insertNode.run("Function", "logout", "src/auth.ts::logout", "src/auth.ts", 35, 50, "typescript", 0, 0);
  insertNode.run("Function", "testLogin", "tests/auth.test.ts::testLogin", "tests/auth.test.ts", 5, 25, "typescript", 1, 0);

  const insertEdge = db.prepare(
    `INSERT INTO edges (kind, source_qualified, target_qualified, file_path, line, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  insertEdge.run("CALLS", "src/auth.ts::login", "src/auth.ts::logout", "src/auth.ts", 20, 0);
  insertEdge.run("TESTED_BY", "src/auth.ts::login", "tests/auth.test.ts::testLogin", "tests/auth.test.ts", 5, 0);
  insertEdge.run("CONTAINS", "src/auth.ts", "src/auth.ts::login", "src/auth.ts", 10, 0); // should be skipped

  db.close();
}

const PROJECT_ID = "p1";

describe("importCrgIntoTarget", () => {
  let tmpDir: string;
  let cloneBase: string;
  let crgDbPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "crg-import-"));
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "crg-import-base-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
    crgDbPath = path.join(tmpDir, "crg.db");
    seedCrgDb(crgDbPath);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("populates files, symbols, edges from a CRG-shaped sqlite", async () => {
    const targetDb = await openGraphDb(PROJECT_ID);
    const result = importCrgIntoTarget(crgDbPath, targetDb);

    expect(result.filesIndexed).toBe(2);
    expect(result.symbolsInserted).toBe(3);
    expect(result.edgesInserted).toBe(2);
    expect(result.perLanguage.typescript.files).toBe(2);

    const files = targetDb.prepare<[], { path: string; is_test: number }>(
      `SELECT path, is_test FROM files ORDER BY path`
    ).all();
    expect(files.map((f) => f.path)).toEqual(["src/auth.ts", "tests/auth.test.ts"]);
    expect(files.find((f) => f.path === "tests/auth.test.ts")?.is_test).toBe(1);

    const symbols = targetDb.prepare<[], { name: string; kind: string }>(
      `SELECT name, kind FROM symbols ORDER BY name`
    ).all();
    expect(symbols.map((s) => s.name)).toEqual(["login", "logout", "testLogin"]);

    const edges = targetDb.prepare<[], { kind: string }>(
      `SELECT kind FROM edges`
    ).all();
    expect(edges.map((e) => e.kind).sort()).toEqual(["call", "test_covers"]);

    targetDb.close();
  });

  it("re-importing clears previous data (idempotent)", async () => {
    const targetDb = await openGraphDb(PROJECT_ID);
    importCrgIntoTarget(crgDbPath, targetDb);
    const after1 = targetDb.prepare("SELECT COUNT(*) AS c FROM files").get() as { c: number };
    importCrgIntoTarget(crgDbPath, targetDb);
    const after2 = targetDb.prepare("SELECT COUNT(*) AS c FROM files").get() as { c: number };
    expect(after2.c).toBe(after1.c);
    targetDb.close();
  });
});

describe("runCodeReviewGraph", () => {
  let tmpDir: string;
  let cloneBase: string;
  let restoreEnv: () => Promise<void>;

  beforeEach(async () => {
    // The CLI runs as a real child process: it gets a scrubbed env.
    restoreEnv = await scrubProcessEnv();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "crg-spawn-"));
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "crg-spawn-base-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await restoreEnv();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(cloneBase, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("puts CRG_DATA_DIR in the project's graph store", () => {
    expect(getCrgDataDir(PROJECT_ID)).toBe(path.join(cloneBase, "graphs", PROJECT_ID, "crg"));
    expect(getCrgDbPath(PROJECT_ID)).toBe(
      path.join(cloneBase, "graphs", PROJECT_ID, "crg", "graph.db")
    );
  });

  it("runs the CLI with CRG_DATA_DIR at <CLONE_BASE_DIR>/graphs/<id>/crg and writes nothing to the repo", async () => {
    const repoPath = path.join(tmpDir, "repo");
    await fs.mkdir(repoPath);
    const seeded = path.join(tmpDir, "seeded-crg.db");
    seedCrgDb(seeded);
    const envOut = path.join(tmpDir, "env.out");
    // A stand-in for code-review-graph: records its env and drops the seeded
    // graph where it was told to.
    const fakeBinary = path.join(tmpDir, "fake-crg.sh");
    await fs.writeFile(
      fakeBinary,
      [
        "#!/bin/sh",
        `printf '%s\n%s\n' "$CRG_DATA_DIR" "$CRG_REPO_ROOT" > '${envOut}'`,
        `cp '${seeded}' "$CRG_DATA_DIR/graph.db"`,
        "",
      ].join("\n"),
      { mode: 0o755 }
    );

    const targetDb = await openGraphDb(PROJECT_ID);
    const result = await runCodeReviewGraph(repoPath, targetDb, {
      projectId: PROJECT_ID,
      binary: fakeBinary,
      timeoutMs: 5000,
    });
    targetDb.close();

    const [dataDir, repoRoot] = (await fs.readFile(envOut, "utf-8")).trim().split("\n");
    expect(dataDir).toBe(path.join(cloneBase, "graphs", PROJECT_ID, "crg"));
    expect(repoRoot).toBe(repoPath);
    expect(result.filesIndexed).toBe(2);
    await expect(fs.readdir(repoPath)).resolves.toEqual([]);
  });

  it("throws CodeReviewGraphMissingError when binary is missing", async () => {
    const targetDb = await openGraphDb(PROJECT_ID);
    // An absolute path skips the PATH search. A bare name depends on the host:
    // an unsearchable PATH entry (e.g. /usr/local/bin as drwx------ root) turns
    // the lookup's ENOENT into EACCES.
    await expect(
      runCodeReviewGraph(tmpDir, targetDb, {
        projectId: PROJECT_ID,
        binary: path.join(tmpDir, "definitely-not-a-real-binary-xyz"),
        timeoutMs: 5000,
      })
    ).rejects.toBeInstanceOf(CodeReviewGraphMissingError);
    targetDb.close();
  });

  it("throws CodeReviewGraphRunError when subprocess exits non-zero", async () => {
    const targetDb = await openGraphDb(PROJECT_ID);
    await expect(
      runCodeReviewGraph(tmpDir, targetDb, {
        projectId: PROJECT_ID,
        binary: "false",
        timeoutMs: 5000,
      })
    ).rejects.toBeInstanceOf(CodeReviewGraphRunError);
    targetDb.close();
  });

  describe("the indexer process", () => {
    /** Every pid a fake wrote down: none may outlive its test. */
    let pidFiles: string[];

    beforeEach(() => {
      pidFiles = [];
    });

    afterEach(async () => {
      for (const pidFile of pidFiles) {
        const pid = Number(await readPidText(pidFile));
        if (pid && isAlive(pid)) process.kill(pid, "SIGKILL");
      }
    });

    /** A node script that stands in for code-review-graph. */
    async function writeFakeCrg(lines: string[]): Promise<string> {
      const file = path.join(tmpDir, "fake-crg.cjs");
      await fs.writeFile(
        file,
        [
          `#!${process.execPath}`,
          'const fs = require("node:fs");',
          'const { spawn } = require("node:child_process");',
          ...lines,
          "",
        ].join("\n"),
        { mode: 0o755 }
      );
      return file;
    }

    /**
     * The start of a fake that forks a worker, like the indexer's process pool:
     * the worker inherits stdout and stderr. The pids are on disk once the
     * worker runs.
     */
    function forkWorker(): { lines: string[]; leaderPid: string; workerPid: string } {
      const leaderPid = path.join(tmpDir, "leader.pid");
      const workerPid = path.join(tmpDir, "worker.pid");
      pidFiles.push(leaderPid, workerPid);
      return {
        leaderPid,
        workerPid,
        lines: [
          'const worker = spawn("sleep", ["60"], { stdio: "inherit" });',
          `fs.writeFileSync(${JSON.stringify(leaderPid)}, String(process.pid));`,
          `fs.writeFileSync(${JSON.stringify(workerPid)}, String(worker.pid));`,
        ],
      };
    }

    async function run(
      binary: string,
      options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv }
    ): Promise<unknown> {
      const targetDb = await openGraphDb(PROJECT_ID);
      try {
        return await runCodeReviewGraph(tmpDir, targetDb, {
          projectId: PROJECT_ID,
          binary,
          ...options,
        });
      } finally {
        targetDb.close();
      }
    }

    it("gets an allowlisted env: the CRG paths and ~/.local/bin on PATH, none of the app's secrets", async () => {
      const seeded = path.join(tmpDir, "seeded-crg.db");
      seedCrgDb(seeded);
      const envOut = path.join(tmpDir, "child-env.json");
      vi.stubEnv("DATABASE_URL", "postgresql://app:canary@localhost:5432/app");
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-canary");
      const binary = await writeFakeCrg([
        `fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env));`,
        `fs.copyFileSync(${JSON.stringify(seeded)}, process.env.CRG_DATA_DIR + "/graph.db");`,
      ]);

      await run(binary, {
        timeoutMs: 10_000,
        env: {
          NODE_ENV: "test",
          CRG_DATA_DIR: tmpDir,
          CRG_REPO_ROOT: cloneBase,
          CRG_WORKERS: "2",
        },
      });

      const childEnv = JSON.parse(await fs.readFile(envOut, "utf-8")) as Record<string, string>;
      expect(childEnv).not.toHaveProperty("DATABASE_URL");
      expect(childEnv).not.toHaveProperty("AUTH_SECRET");
      expect(childEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(childEnv.CRG_DATA_DIR).toBe(getCrgDataDir(PROJECT_ID));
      expect(childEnv.CRG_REPO_ROOT).toBe(tmpDir);
      expect(childEnv.CRG_WORKERS).toBe("2");
      expect(childEnv.PATH.split(path.delimiter)).toEqual([
        path.join(os.homedir(), ".local", "bin"),
        ...(process.env.PATH ?? "").split(path.delimiter),
      ]);
    }, 15_000);

    it("stops the whole group with output_too_large when stdout passes the cap", async () => {
      const { lines, leaderPid, workerPid } = forkWorker();
      // 40 MiB, over the cap of 32 MiB, then it stays alive.
      const binary = await writeFakeCrg([
        ...lines,
        "const chunk = Buffer.alloc(1024 * 1024, 120);",
        "let left = 40;",
        "const write = () => { if (left-- > 0) process.stdout.write(chunk, write); };",
        "write();",
        "setInterval(() => {}, 1000);",
      ]);

      const error = await run(binary, { timeoutMs: 10_000 }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CliOutputTooLargeError);
      expect(error).toMatchObject({ code: "output_too_large" });
      await expectGone(leaderPid);
      await expectGone(workerPid);
    }, 20_000);

    it("on a timeout, ends the processes the indexer forked too, and keeps what it said last", async () => {
      const { lines, leaderPid, workerPid } = forkWorker();
      const binary = await writeFakeCrg([
        ...lines,
        'process.stderr.write("parsing src/huge.ts\\n");',
        "setInterval(() => {}, 1000);",
      ]);

      const error = await run(binary, { timeoutMs: 3_000 }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CodeReviewGraphRunError);
      expect(error).toMatchObject({
        message: "code-review-graph timed out after 3000ms",
        exitCode: null,
        stderr: "parsing src/huge.ts\n",
      });
      await expectGone(leaderPid);
      await expectGone(workerPid);
    }, 20_000);

    it("on a timeout, settles also when the indexer exited and a forked process holds its output", async () => {
      const { lines, leaderPid, workerPid } = forkWorker();
      const binary = await writeFakeCrg([...lines, "process.exit(0);"]);

      // Let the real fork finish before expiring the wrapper's clock. On a
      // loaded machine even starting Node can take longer than a second.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let failure: unknown;
        const outcome = run(binary, { timeoutMs: 60_000 }).catch((error: unknown) => {
          failure = error;
        });
        await vi.waitFor(async () => {
          const leader = Number(await readPidText(leaderPid));
          const worker = Number(await readPidText(workerPid));
          expect(leader).toBeGreaterThan(0);
          expect(worker).toBeGreaterThan(0);
          expect(isAlive(leader)).toBe(false);
          expect(isAlive(worker)).toBe(true);
        }, { timeout: 10_000 });
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(failure).toBeInstanceOf(CodeReviewGraphRunError), {
          timeout: CLI_KILL_GRACE_MS + 2_000,
        });
        await outcome;
        expect(failure).toMatchObject({ message: "code-review-graph timed out after 60000ms" });
        await expectGone(workerPid);
      } finally {
        vi.useRealTimers();
      }
    }, CLI_KILL_GRACE_MS + 15_000);

    it("keeps masked stderr on a timeout when a process outside the group holds a pipe open", async () => {
      const workerPid = path.join(tmpDir, "worker.pid");
      pidFiles.push(workerPid);
      const binary = await writeFakeCrg([
        'const worker = spawn("sleep", ["60"], { detached: true, stdio: "inherit" });',
        'fs.writeSync(2, "parsing sk-testing\\n");',
        `fs.writeFileSync(${JSON.stringify(workerPid)}, String(worker.pid));`,
        "worker.unref();",
      ]);
      const spawn = vi.spyOn(cliProcess, "spawnCliProcess");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const outcome = run(binary, { timeoutMs: 60_000 }).catch((error: unknown) => error);
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 5_000 });
        const handle = spawn.mock.results[0].value;
        await expect(handle.exited).resolves.toMatchObject({ code: 0 });
        const worker = Number(await readPidText(workerPid));
        expect(worker).toBeGreaterThan(0);
        await vi.waitFor(() => expect(handle.stderrTail).toContain("parsing sk-***REDACTED***"));
        await vi.advanceTimersByTimeAsync(60_000 + CLI_KILL_GRACE_MS + 1_000);
        expect(await outcome).toMatchObject({
          message: "code-review-graph timed out after 60000ms",
          stderr: "parsing sk-***REDACTED***\n",
        });
        expect(isAlive(worker)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }, 15_000);

    it("keeps a timeout as the cause when shutdown itself floods stdout", async () => {
      const ready = path.join(tmpDir, "ready.pid");
      pidFiles.push(ready);
      const binary = await writeFakeCrg([
        'process.on("SIGTERM", () => process.stdout.write(Buffer.alloc(40 * 1024 * 1024), () => process.exit(0)));',
        'fs.writeSync(2, "parsing sk-testing\\n");',
        `fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ]);
      const spawn = vi.spyOn(cliProcess, "spawnCliProcess");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const outcome = run(binary, { timeoutMs: 60_000 }).catch((error: unknown) => error);
        await vi.waitFor(async () => expect(await readPidText(ready)).not.toBe(""), {
          timeout: 5_000,
        });
        const handle = spawn.mock.results[0].value;
        await vi.advanceTimersByTimeAsync(60_000);
        // Omit stdout from the failure diff if the helper missed the flood.
        await expect(handle.output.then(() => undefined)).rejects.toBeInstanceOf(CliOutputTooLargeError);
        expect(await outcome).toMatchObject({
          message: "code-review-graph timed out after 60000ms",
          stderr: "parsing sk-***REDACTED***\n",
        });
      } finally {
        vi.useRealTimers();
      }
    }, CLI_KILL_GRACE_MS + 10_000);

    it.each(["cancel", "overflow"] as const)(
      "waits for a worker that closed its pipes and ignores SIGTERM on %s",
      async (stop) => {
        const leaderFile = path.join(tmpDir, "leader.pid");
        const workerFile = path.join(tmpDir, "worker.pid");
        pidFiles.push(leaderFile, workerFile);
        // Neither pipe keeps the wrapper waiting for this writer. Only the
        // group SIGKILL can end it, even after the leader obeys SIGTERM.
        const binary = await writeFakeCrg([
          `fs.writeFileSync(${JSON.stringify(leaderFile)}, String(process.pid));`,
          `const worker = spawn("sh", ["-c", 'trap "" TERM; echo $$ > "$1"; exec sleep 60', "sh", ${JSON.stringify(workerFile)}], { stdio: "ignore" });`,
          ...(stop === "overflow"
            ? [
                `const wait = setInterval(() => {`,
                `  if (!fs.existsSync(${JSON.stringify(workerFile)})) return;`,
                "  clearInterval(wait);",
                "  process.stdout.write(Buffer.alloc(40 * 1024 * 1024));",
                "}, 10);",
              ]
            : []),
        ]);
        const controller = new AbortController();
        const outcome = run(binary, { timeoutMs: 10_000, signal: controller.signal }).catch(
          (error: unknown) => error
        );
        await expect.poll(() => readPidText(workerFile), { timeout: 5_000 }).not.toBe("");
        if (stop === "cancel") controller.abort();
        expect(await outcome).toBeInstanceOf(
          stop === "cancel" ? AuditCanceledError : CliOutputTooLargeError
        );
        const leader = Number(await readPidText(leaderFile));
        const worker = Number(await readPidText(workerFile));
        expect(leader).toBeGreaterThan(0);
        expect(worker).toBeGreaterThan(0);
        expect(isAlive(worker)).toBe(false);
        expect(isAlive(-leader)).toBe(false);
      },
      CLI_KILL_GRACE_MS + 15_000
    );

    it("stops the whole group on a cancel and says that it was canceled", async () => {
      const { lines, leaderPid, workerPid } = forkWorker();
      const binary = await writeFakeCrg([...lines, "setInterval(() => {}, 1000);"]);
      const controller = new AbortController();

      const outcome = run(binary, { timeoutMs: 8_000, signal: controller.signal }).catch(
        (caught: unknown) => caught
      );
      await expect.poll(() => readPidText(workerPid), { timeout: 5_000 }).not.toBe("");
      controller.abort();
      const error = await outcome;

      expect(error).toBeInstanceOf(AuditCanceledError);
      expect((error as Error).message).toMatch(/canceled/);
      await expectGone(leaderPid);
      await expectGone(workerPid);
    }, 20_000);

    it("starts nothing when the run is already canceled", async () => {
      const marker = path.join(tmpDir, "started");
      const binary = await writeFakeCrg([`fs.writeFileSync(${JSON.stringify(marker)}, "");`]);

      await expect(
        run(binary, { timeoutMs: 5_000, signal: AbortSignal.abort() })
      ).rejects.toBeInstanceOf(AuditCanceledError);

      await expect(fs.access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("imports nothing when the cancel comes after the indexer exited", async () => {
      const seeded = path.join(tmpDir, "seeded-crg.db");
      seedCrgDb(seeded);
      const binary = await writeFakeCrg([
        `fs.copyFileSync(${JSON.stringify(seeded)}, process.env.CRG_DATA_DIR + "/graph.db");`,
      ]);
      const controller = new AbortController();
      // The wrapper looks for the graph after the process exited, before the import.
      const realAccess = fs.access.bind(fs);
      vi.spyOn(fs, "access").mockImplementation(async (target, mode) => {
        if (target === getCrgDbPath(PROJECT_ID)) controller.abort();
        return realAccess(target, mode);
      });

      await expect(
        run(binary, { timeoutMs: 10_000, signal: controller.signal })
      ).rejects.toBeInstanceOf(AuditCanceledError);

      expect(controller.signal.aborted).toBe(true);
      const targetDb = await openGraphDb(PROJECT_ID, { readOnly: true });
      expect(targetDb.prepare("SELECT COUNT(*) AS c FROM files").get()).toEqual({ c: 0 });
      targetDb.close();
    }, 15_000);

    it("a failed run carries the exit code and a masked stderr tail", async () => {
      const binary = await writeFakeCrg([
        'process.stderr.write("KeyError: sk-test-1234567890\\n");',
        "process.exitCode = 3;",
      ]);

      const error = await run(binary, { timeoutMs: 10_000 }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CodeReviewGraphRunError);
      expect(error).toMatchObject({
        message: "code-review-graph exited with code 3",
        exitCode: 3,
        stderr: "KeyError: sk-***REDACTED***\n",
      });
    }, 15_000);
  });
});

/** The pid on disk, or "" while the fake has not written it yet. */
async function readPidText(pidFile: string): Promise<string> {
  try {
    return await fs.readFile(pidFile, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** The pid was written, and its process ends within 2 s: before the SIGKILL of the grace period. */
async function expectGone(pidFile: string): Promise<void> {
  const pid = Number(await readPidText(pidFile));
  expect(pid).toBeGreaterThan(0);
  await expect.poll(() => isAlive(pid), { timeout: 2_000 }).toBe(false);
}
