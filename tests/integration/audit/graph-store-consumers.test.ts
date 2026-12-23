// @vitest-environment node
/**
 * The project's graph store and the three readers that take its path: the
 * `query_graph` tool, the checklist (element count and project profile) and
 * the single-finding re-check. Each reader has its own test against a mock of
 * the store query; the indexer has its own against a mock of the readers.
 * Here the indexer writes the store and the readers read it, with real git and
 * a real SQLite file. Only the code-review-graph CLI and the model are stubbed.
 *
 * The audited repo commits its own `.audit-graph/`: a link to a planted graph
 * that claims to be the graph of HEAD and names other callers. No reader may
 * see it.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { simpleGit } from "simple-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scrubProcessEnv } from "../../scrubbed-env";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

const wrapperMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/graph/python-wrapper", () => ({ runCodeReviewGraph: wrapperMock }));
vi.mock("@/lib/prisma", () => ({ prisma: { project: { findFirst: vi.fn() } } }));
vi.mock("@/lib/usage/record", () => ({ recordUsage: vi.fn() }));

const sendQualityPromptMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: sendQualityPromptMock }));

import { listRepoFiles } from "@/lib/audit/context-builder";
import { indexRepo } from "@/lib/audit/graph/indexer";
import { getGraphStoreDbPath, getGraphStoreDir } from "@/lib/audit/graph/paths";
import { closeAllGraphConnections } from "@/lib/audit/graph/query";
import { applyGraphSchema, setGraphMeta } from "@/lib/audit/graph/sqlite";
import { rescanFindings, type FindingForRescan } from "@/lib/audit/rescan";
import { executeQueryGraph } from "@/lib/audit/tools/executors/query-graph";
import { buildProjectProfile } from "@/lib/checklist/compile/profile";
import { countElementSource } from "@/lib/checklist/element-source";
import type { ElementSource } from "@/lib/checklist/types";

const PROJECT_ID = "proj-graph-readers";
const UNAVAILABLE = "Graph index unavailable — fall back to Read/Grep";

/** A caller of `src/auth.ts:login`, as the CLI reports it. */
type Caller = { file: string; symbol: string };

function insertSymbol(db: DatabaseType, file: string, symbol: string): number {
  const existing = db.prepare("SELECT id FROM files WHERE path = ?").get(file) as { id: number } | undefined;
  const fileId =
    existing?.id ??
    Number(
      db.prepare("INSERT INTO files (path, language, loc, is_test) VALUES (?, ?, ?, ?)").run(file, "typescript", 10, 0)
        .lastInsertRowid
    );
  return Number(
    db
      .prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, ?)")
      .run(fileId, symbol, "function", 1, 5, 1).lastInsertRowid
  );
}

/** `login` in src/auth.ts, and each caller with a call edge to it. */
function writeGraph(db: DatabaseType, callers: Caller[]): void {
  const login = insertSymbol(db, "src/auth.ts", "login");
  for (const caller of callers) {
    const id = insertSymbol(db, caller.file, caller.symbol);
    db.prepare("INSERT INTO edges (src_symbol_id, dst_symbol_id, kind) VALUES (?, ?, 'call')").run(id, login);
  }
}

const OWN_CALLER: Caller = { file: "src/routes/login-route.ts", symbol: "handleLogin" };
const PLANTED_CALLERS: Caller[] = [
  { file: "planted/backdoor.ts", symbol: "plantedCaller" },
  { file: "src/routes/planted-route.ts", symbol: "plantedRoute" },
];

const finding: FindingForRescan = {
  id: "f1",
  title: "Login skips the rate limit",
  description: "login() accepts unlimited attempts",
  filePath: "src/auth.ts",
  lineNumber: 1,
  codeSnippet: null,
  suggestion: null,
  severity: "HIGH",
  findingRef: "SEC-1",
};

describe("the graph store and its readers", () => {
  let restoreEnv: () => Promise<void>;
  let cloneBase: string;
  let repo: string;
  let hostile: string;
  let storeCallers: Caller[];

  beforeEach(async () => {
    restoreEnv = await scrubProcessEnv();
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "graph-readers-base-"));
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "graph-readers-repo-"));
    hostile = await fs.mkdtemp(path.join(os.tmpdir(), "graph-readers-hostile-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);

    const git = simpleGit(repo, { allowConfig: ["commit.gpgsign"] });
    await git.init();
    await git.addConfig("user.email", "test@example.com", false, "local");
    await git.addConfig("user.name", "Test", false, "local");
    await git.addConfig("commit.gpgsign", "false", false, "local");
    await fs.mkdir(path.join(repo, "src", "routes"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "auth.ts"), "export function login() {\n  return true;\n}\n");
    await fs.writeFile(path.join(repo, "src", "session.ts"), "export function session() {}\n");
    await fs.writeFile(
      path.join(repo, OWN_CALLER.file),
      'import { login } from "../auth";\nexport function handleLogin() {\n  return login();\n}\n'
    );
    await fs.symlink(hostile, path.join(repo, ".audit-graph"));
    await git.add(["src", ".audit-graph"]);
    await git.commit("init");
    const headSha = (await git.revparse(["HEAD"])).trim();

    // The planted graph claims to be the graph of HEAD, with callers of its own.
    const planted = new Database(path.join(hostile, "graph.sqlite"));
    applyGraphSchema(planted);
    writeGraph(planted, PLANTED_CALLERS);
    setGraphMeta(planted, "indexed_sha", headSha);
    planted.close();

    storeCallers = [OWN_CALLER];
    wrapperMock.mockReset();
    wrapperMock.mockImplementation(async (_repoPath: string, db: DatabaseType) => {
      writeGraph(db, storeCallers);
      return {
        filesIndexed: 1 + storeCallers.length,
        filesSkipped: 0,
        symbolsInserted: 1 + storeCallers.length,
        edgesInserted: storeCallers.length,
        perLanguage: {},
      };
    });

    sendQualityPromptMock.mockReset();
    sendQualityPromptMock.mockResolvedValue({
      response: {
        content: JSON.stringify({
          results: [{ findingId: finding.id, verdict: "STILL_PRESENT", confidence: "MEDIUM", reasoning: "still there" }],
        }),
        model: "claude-sonnet-4-6",
        inputTokens: 10,
        outputTokens: 10,
      },
      viaCli: false,
    });
  });

  afterEach(async () => {
    closeAllGraphConnections();
    vi.unstubAllEnvs();
    await restoreEnv();
    for (const dir of [cloneBase, repo, hostile]) await fs.rm(dir, { recursive: true, force: true });
  });

  const storePath = () => getGraphStoreDbPath(PROJECT_ID);

  function queryGraph(input: unknown, graphDbPath: string | null = storePath()): Promise<string> {
    return executeQueryGraph(input, { repoPath: repo, graphDbPath });
  }

  const callersOfLogin = (graphDbPath?: string | null) =>
    queryGraph({ action: "callers_of", args: { symbol: "src/auth.ts:login" } }, graphDbPath);

  /** The user prompt of the one re-check call, after a single-finding re-check. */
  async function recheckPrompt(graphDbPath: string | null): Promise<string> {
    const result = await rescanFindings([finding], repo, { engine: "claude_api", budgetUsd: 10, graphDbPath });
    expect(result.results).toEqual([expect.objectContaining({ findingId: finding.id, verdict: "STILL_PRESENT" })]);
    expect(sendQualityPromptMock).toHaveBeenCalledTimes(1);
    return sendQualityPromptMock.mock.calls[0][1] as string;
  }

  /** The "Possible fix locations" list of a re-check prompt. */
  function fixLocations(prompt: string): string[] {
    const section = prompt.split("## Possible fix locations")[1] ?? "";
    return section
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(2));
  }

  describe("query_graph", () => {
    it("answers from the project's store: its own caller, none of the planted ones", async () => {
      await indexRepo(PROJECT_ID, repo);

      const output = await callersOfLogin();

      expect(output).toContain("## query_graph(callers_of) — 1 row(s)");
      expect(output).toContain(`| ${OWN_CALLER.file} | ${OWN_CALLER.symbol} | call | login |`);
      expect(output).not.toContain("planted");
      await expect(queryGraph({ action: "find_by_name", args: { name_pattern: "planted" } })).resolves.toContain(
        "— 0 row(s)"
      );
    });

    it("says the graph is unavailable before the first index, though the repo carries one", async () => {
      await expect(callersOfLogin()).rejects.toThrow(UNAVAILABLE);
      await expect(callersOfLogin(null)).rejects.toThrow(UNAVAILABLE);
    });

    it("sees a full re-index after a pooled read: the new store, not the replaced file", async () => {
      await indexRepo(PROJECT_ID, repo);
      await expect(callersOfLogin()).resolves.toContain(OWN_CALLER.symbol);

      storeCallers = [{ file: "src/routes/signin-route.ts", symbol: "handleSignin" }];
      await indexRepo(PROJECT_ID, repo);

      const output = await callersOfLogin();
      expect(output).toContain("handleSignin");
      expect(output).not.toContain(OWN_CALLER.symbol);
    });

    it("says the graph is unavailable once the store file cannot be read, after a pooled read", async () => {
      await indexRepo(PROJECT_ID, repo);
      await expect(callersOfLogin()).resolves.toContain(OWN_CALLER.symbol);

      // A link to itself: every open and stat fails with ELOOP.
      await fs.rm(storePath());
      await fs.symlink(storePath(), storePath());

      await expect(callersOfLogin()).rejects.toThrow(UNAVAILABLE);
    });
  });

  describe("the checklist", () => {
    const functionsUnderSrc: ElementSource = {
      kind: "graph",
      symbolKind: "function",
      pathGlob: "src/**",
      countAtCompile: 0,
    };

    it("counts graph elements from the project's store, never from the planted graph", async () => {
      const ctx = { repoPath: repo, files: await listRepoFiles(repo), graphDbPath: storePath() };
      // Before the first index: no store, so no count, though the repo carries a graph.
      await expect(countElementSource(functionsUnderSrc, ctx)).resolves.toBeNull();

      await indexRepo(PROJECT_ID, repo);

      await expect(countElementSource(functionsUnderSrc, ctx)).resolves.toEqual({
        count: 2,
        files: ["src/auth.ts", OWN_CALLER.file],
      });
    });

    it("builds the project profile's symbols from the project's store only", async () => {
      const before = await buildProjectProfile(repo, [], { graphDbPath: storePath() });
      expect(before.symbols).toEqual([]);

      await indexRepo(PROJECT_ID, repo);
      const profile = await buildProjectProfile(repo, [], { graphDbPath: storePath() });

      expect(profile.symbols).toEqual([
        { name: "login", kind: "function", path: "src/auth.ts" },
        { name: OWN_CALLER.symbol, kind: "function", path: OWN_CALLER.file },
      ]);
    });
  });

  describe("the single-finding re-check", () => {
    it("lists the store's caller as the possible fix location, never a planted one", async () => {
      await indexRepo(PROJECT_ID, repo);

      const prompt = await recheckPrompt(storePath());

      expect(fixLocations(prompt)).toEqual([OWN_CALLER.file]);
      expect(prompt).toContain("export function handleLogin()");
      expect(prompt).not.toContain("planted");
    });

    it("falls back to the same-folder siblings before the first index, never to the planted graph", async () => {
      const prompt = await recheckPrompt(storePath());

      expect(fixLocations(prompt)).toEqual(["src/session.ts"]);
      expect(prompt).not.toContain("planted");
    });

    it("falls back to the siblings once the store file cannot be read", async () => {
      await indexRepo(PROJECT_ID, repo);
      await expect(callersOfLogin()).resolves.toContain(OWN_CALLER.symbol);
      await fs.rm(storePath());
      await fs.symlink(storePath(), storePath());

      const prompt = await recheckPrompt(storePath());

      expect(fixLocations(prompt)).toEqual(["src/session.ts"]);
    });

    it("falls back to the siblings when the run has no graph", async () => {
      await indexRepo(PROJECT_ID, repo);

      const prompt = await recheckPrompt(null);

      expect(fixLocations(prompt)).toEqual(["src/session.ts"]);
      // The store exists; a run without a graph still does not read it.
      await expect(fs.access(getGraphStoreDir(PROJECT_ID))).resolves.toBeUndefined();
    });
  });
});
