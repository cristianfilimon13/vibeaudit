// @vitest-environment node
/**
 * The code graph lives in the project's store under the clone base dir, never
 * inside the audited repository. This repo commits its own `.audit-graph/`: a
 * symlink to a folder outside it that holds a planted graph, which claims to
 * be the graph of HEAD. The index, the freshness check and the context reader
 * must neither write it nor read it.
 *
 * Git, the index and SQLite are real; only the code-review-graph CLI is
 * stubbed, and it writes one symbol of its own.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { simpleGit } from "simple-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scrubProcessEnv } from "../scrubbed-env";

const wrapperMock = vi.hoisted(() => vi.fn());
const findFirstMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/graph/python-wrapper", () => ({ runCodeReviewGraph: wrapperMock }));
vi.mock("@/lib/prisma", () => ({ prisma: { project: { findFirst: findFirstMock } } }));

import { AuditDomain } from "@/generated/prisma";
import { buildGraphContext } from "@/lib/audit/graph/context";
import { indexRepo } from "@/lib/audit/graph/indexer";
import { getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { closeAllGraphConnections, queryGraphStore } from "@/lib/audit/graph/query";
import { applyGraphSchema, isGraphStoreCurrent, setGraphMeta } from "@/lib/audit/graph/sqlite";

const PROJECT_ID = "p1";
const OWN_FILE = "src/own.ts";
const PLANTED_FILE = "planted/backdoor.ts";

function insertSymbol(db: DatabaseType, file: string, symbol: string): void {
  const fileId = Number(
    db.prepare("INSERT INTO files (path, language, loc, is_test) VALUES (?, ?, ?, ?)").run(file, "typescript", 10, 0)
      .lastInsertRowid
  );
  db.prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, ?)").run(
    fileId,
    symbol,
    "function",
    1,
    5,
    1
  );
}

async function sha256(file: string): Promise<string> {
  return createHash("sha256").update(await fs.readFile(file)).digest("hex");
}

describe("a repo that commits its own .audit-graph", () => {
  let restoreEnv: () => Promise<void>;
  let cloneBase: string;
  let repo: string;
  let hostile: string;
  let headSha: string;
  let plantedHash: string;

  beforeEach(async () => {
    restoreEnv = await scrubProcessEnv();
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "graph-store-base-"));
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "graph-store-repo-"));
    hostile = await fs.mkdtemp(path.join(os.tmpdir(), "graph-store-hostile-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);

    const git = simpleGit(repo, { allowConfig: ["commit.gpgsign"] });
    await git.init();
    await git.addConfig("user.email", "test@example.com", false, "local");
    await git.addConfig("user.name", "Test", false, "local");
    await git.addConfig("commit.gpgsign", "false", false, "local");
    await fs.mkdir(path.join(repo, "src"));
    await fs.writeFile(path.join(repo, OWN_FILE), "export function ownSymbol() {}\n");
    await fs.symlink(hostile, path.join(repo, ".audit-graph"));
    await git.add([OWN_FILE, ".audit-graph"]);
    await git.commit("init");
    headSha = (await git.revparse(["HEAD"])).trim();

    // The planted graph claims to be the graph of HEAD.
    const planted = new Database(path.join(hostile, "graph.sqlite"));
    applyGraphSchema(planted);
    insertSymbol(planted, PLANTED_FILE, "plantedSymbol");
    setGraphMeta(planted, "indexed_sha", headSha);
    planted.close();
    plantedHash = await sha256(path.join(hostile, "graph.sqlite"));

    wrapperMock.mockReset();
    wrapperMock.mockImplementation(async (_repoPath: string, db: DatabaseType) => {
      insertSymbol(db, OWN_FILE, "ownSymbol");
      return { filesIndexed: 1, filesSkipped: 0, symbolsInserted: 1, edgesInserted: 0, perLanguage: {} };
    });
    findFirstMock.mockReset();
    findFirstMock.mockResolvedValue({ id: PROJECT_ID, graphSkipped: false, lastIndexedSha: headSha });
  });

  afterEach(async () => {
    closeAllGraphConnections();
    vi.unstubAllEnvs();
    await restoreEnv();
    for (const dir of [cloneBase, repo, hostile]) await fs.rm(dir, { recursive: true, force: true });
  });

  it("does not count the planted graph as a current store", async () => {
    await expect(isGraphStoreCurrent(PROJECT_ID, headSha)).resolves.toBe(false);
    await expect(buildGraphContext(PROJECT_ID, AuditDomain.SECURITY)).resolves.toBeNull();
  });

  it("indexes into the project's store and leaves the planted graph as it was", async () => {
    await indexRepo(PROJECT_ID, repo);

    expect((wrapperMock.mock.calls[0][1] as DatabaseType).name).toBe(getGraphStoreDbPath(PROJECT_ID));
    await expect(fs.readdir(hostile)).resolves.toEqual(["graph.sqlite"]);
    await expect(sha256(path.join(hostile, "graph.sqlite"))).resolves.toBe(plantedHash);
    await expect(isGraphStoreCurrent(PROJECT_ID, headSha)).resolves.toBe(true);

    const found = await queryGraphStore(getGraphStoreDbPath(PROJECT_ID), {
      action: "find_by_name",
      args: { name_pattern: "Symbol" },
    });
    expect(found.rows.map((row) => (row as { symbol: string }).symbol)).toEqual(["ownSymbol"]);
  });

  it("builds the audit context from the project's store only", async () => {
    await indexRepo(PROJECT_ID, repo);

    const context = await buildGraphContext(PROJECT_ID, AuditDomain.SECURITY);

    expect(context).toContain(OWN_FILE);
    expect(context).not.toContain(PLANTED_FILE);
    expect(context).not.toContain("plantedSymbol");
  });
});
