/**
 * The DRAFT on disk against the real DB:
 * the version row, its items and the summary are written; a crashed draft
 * resumes without duplicates; a scoped recompile copies the unchanged items
 * (same contentHash, same enabled) with their deviations and puts the
 * contested element as a clean case; `approveDraftUnedited` supersedes the
 * old APPROVED and refuses a second approval.
 *
 * LLM and validator are mocked (the engine tier covers the real validator);
 * the profile, the trial copy and the code ref are real, on the validator
 * fixture repo. Catalog rows use catalogVersion 9061 in domain LOGGING.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { CompileCandidate, ValidationContext, ValidationResult } from "@/lib/checklist/compile/validator";
import type { CompileSummary, TestCase } from "@/lib/checklist/types";

import { dbClient } from "../setup";

const mocks = vi.hoisted(() => ({
  sendQualityPrompt: vi.fn(),
  validateCandidate: vi.fn(),
}));

vi.mock("@/lib/prisma", async () => {
  const setup = await import("../setup");
  return { prisma: setup.dbClient };
});
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));
vi.mock("@/lib/audit/models", () => ({ getQualityModel: () => "claude-sonnet-4-6" }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/checklist/compile/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/checklist/compile/validator")>()),
  validateCandidate: (...args: unknown[]) => mocks.validateCandidate(...args),
}));

import { ChecklistApprovalConflictError, approveDraftUnedited } from "@/lib/checklist/approve-unedited";
import { compileChecklist, type CompileChecklistInput } from "@/lib/checklist/compile/compile";

const REPO = path.resolve(__dirname, "../../fixtures/checklist/validator/repo");
const CATALOG_VERSION = 9061;
const KEYS = ["T06-DB-A", "T06-DB-B", "T06-DB-C"];

let cloneBase: string;
let previousCloneBase: string | undefined;
const userIds: string[] = [];

function accepted(candidate: CompileCandidate): ValidationResult {
  const compiled = candidate.ruleYaml !== null;
  return {
    ok: true,
    rejectedBy: null,
    feedback: "",
    flags: [],
    inventoryValid: compiled,
    inventoryRuleId: compiled ? `${candidate.checkKey}.inventory` : null,
    violationRuleId: compiled ? `${candidate.checkKey}.violation` : null,
    trialResult: {
      status: "FAIL",
      elementsExamined: 5,
      elementsExpected: 4,
      failures: [{ elementKey: "el-health", filePath: "src/app/api/health/route.ts", lineNumber: 2, snippet: "export async function GET() {" }],
      mutantDetected: compiled ? true : null,
    },
    testCases: candidate.extraCleanCases.map((testCase): TestCase => ({ ...testCase, status: "validated" })),
  };
}

function answerFor(userPrompt: string): string {
  const checkKey = (JSON.parse(userPrompt.slice(0, userPrompt.indexOf("\n}") + 2)) as { check: { checkKey: string } }).check.checkKey;
  return JSON.stringify({
    class: "COMPILED",
    ruleYaml: `rules:\n  - id: ${checkKey}.inventory\n    pattern: f()\n  - id: ${checkKey}.violation\n    pattern: f()\n`,
    question: null,
    elementSource: { kind: "glob", pattern: "src/app/api/**/route.ts" },
    mutant: { file: "src/app/api/users/route.ts", find: "requireAuth(req)", replace: "noop(req)" },
    criterionKind: "criterion",
    citations: [],
  });
}

function compiledKeys(): string[] {
  return mocks.sendQualityPrompt.mock.calls.map(
    (call) => (JSON.parse((call[1] as string).slice(0, (call[1] as string).indexOf("\n}") + 2)) as { check: { checkKey: string } }).check.checkKey
  );
}

async function seedProject() {
  const user = await dbClient.user.create({ data: { email: `t06-${crypto.randomUUID()}@example.com` } });
  userIds.push(user.id);
  const project = await dbClient.project.create({
    data: { userId: user.id, name: `T06 ${crypto.randomUUID()}`, slug: `t06-${crypto.randomUUID()}`, repoPath: REPO },
  });
  return { userId: user.id, projectId: project.id };
}

function input(projectId: string, overrides: Partial<CompileChecklistInput> = {}): CompileChecklistInput {
  return { projectId, repoPath: REPO, domains: ["LOGGING"], engine: "claude_cli", trigger: "initial", ...overrides };
}

async function cleanup() {
  const projects = await dbClient.project.findMany({ where: { userId: { in: userIds } }, select: { id: true }, take: 100 });
  const projectIds = projects.map((p) => p.id);
  await dbClient.checklistVersion.deleteMany({ where: { projectId: { in: projectIds } } });
  await dbClient.project.deleteMany({ where: { id: { in: projectIds } } });
  await dbClient.user.deleteMany({ where: { id: { in: userIds } } });
  await dbClient.checkCatalogEntry.deleteMany({ where: { catalogId: { startsWith: "T06-DB-" } } });
}

beforeAll(async () => {
  previousCloneBase = process.env.CLONE_BASE_DIR;
  cloneBase = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-compile-draft-"));
  process.env.CLONE_BASE_DIR = cloneBase;
  await dbClient.checkCatalogEntry.deleteMany({ where: { catalogId: { startsWith: "T06-DB-" } } });
  await dbClient.checkCatalogEntry.createMany({
    data: KEYS.map((catalogId) => ({
      catalogId,
      catalogVersion: CATALOG_VERSION,
      domain: "LOGGING" as const,
      intent: `Intent ${catalogId}`,
      criterion: `Criterion ${catalogId}`,
      severity: "MEDIUM" as const,
      standardRefs: ["CWE-778"],
      bindingSpec: { binds: [{ name: "routes", kind: "glob", hints: { nextjs: "src/app/api/**/route.ts" } }], languages: ["ts"] },
      fallbackQuestion: `Question ${catalogId}?`,
      allowedLiterals: [],
    })),
  });
});

afterAll(async () => {
  await cleanup();
  rmSync(cloneBase, { recursive: true, force: true });
  if (previousCloneBase === undefined) delete process.env.CLONE_BASE_DIR;
  else process.env.CLONE_BASE_DIR = previousCloneBase;
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sendQualityPrompt.mockImplementation(async (_system: string, user: string) => ({
    response: { content: answerFor(user), model: "cli", inputTokens: 0, outputTokens: 0, tokensUsed: 0 },
    viaCli: true,
  }));
  mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) => accepted(candidate));
});

describe("compileChecklist → DRAFT version", () => {
  let first: { userId: string; projectId: string; versionId: string };

  it("writes the DRAFT row, its items and the summary", async () => {
    const { userId, projectId } = await seedProject();
    const result = await compileChecklist(input(projectId));
    expect(result.versionId).not.toBeNull();
    first = { userId, projectId, versionId: result.versionId! };

    const version = await dbClient.checklistVersion.findUniqueOrThrow({ where: { id: first.versionId } });
    expect(version).toMatchObject({
      projectId,
      version: 1,
      status: "DRAFT",
      catalogVersion: CATALOG_VERSION,
      baseVersionId: null,
      trigger: "initial",
      triggerScope: [],
      codeRefKind: "content_hash",
      compileEngine: "claude_cli",
    });
    expect(version.codeRef).toMatch(/^[0-9a-f]{64}$/);
    const summary = version.compileSummary as CompileSummary;
    expect(summary).toMatchObject({ items: 3, compiled: 3, failed: 0, attemptsTotal: 3 });
    expect(summary).toEqual(result.summary);

    const items = await dbClient.checklistItem.findMany({ where: { versionId: first.versionId }, orderBy: { position: "asc" }, take: 10 });
    expect(items.map((i) => [i.checkKey, i.position, i.class, i.compileOutcome])).toEqual([
      ["T06-DB-A", 0, "COMPILED", "COMPILED"],
      ["T06-DB-B", 1, "COMPILED", "COMPILED"],
      ["T06-DB-C", 2, "COMPILED", "COMPILED"],
    ]);
    expect(items[0]).toMatchObject({ catalogId: "T06-DB-A", catalogVersion: CATALOG_VERSION, domain: "LOGGING", origin: "CATALOG" });
  });

  it("resumes a crashed DRAFT without duplicates and writes the summary last", async () => {
    const { projectId } = await seedProject();
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) => {
      if (candidate.checkKey === "T06-DB-B") throw new Error("worker died");
      return accepted(candidate);
    });
    await expect(compileChecklist(input(projectId))).rejects.toThrow("worker died");

    const crashed = await dbClient.checklistVersion.findFirstOrThrow({ where: { projectId } });
    expect(crashed.status).toBe("DRAFT");
    expect(crashed.compileSummary).toBeNull();
    expect((await dbClient.checklistItem.findMany({ where: { versionId: crashed.id }, take: 10 })).map((i) => i.checkKey)).toEqual(["T06-DB-A"]);

    mocks.sendQualityPrompt.mockClear();
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) => accepted(candidate));
    const resumed = await compileChecklist(input(projectId, { versionId: crashed.id }));

    expect(resumed.versionId).toBe(crashed.id);
    expect(compiledKeys()).toEqual(["T06-DB-B", "T06-DB-C"]);
    const items = await dbClient.checklistItem.findMany({ where: { versionId: crashed.id }, orderBy: { position: "asc" }, take: 10 });
    expect(items.map((i) => i.checkKey)).toEqual(KEYS);
    expect(await dbClient.checklistVersion.count({ where: { projectId } })).toBe(1);
    const done = await dbClient.checklistVersion.findUniqueOrThrow({ where: { id: crashed.id } });
    expect((done.compileSummary as CompileSummary).items).toBe(3);

    // A finished DRAFT is not resumable.
    await expect(compileChecklist(input(projectId, { versionId: crashed.id }))).rejects.toThrow(/not a DRAFT in compilation/);
  });

  it("recompiles only the scope, copying the other items and their deviations unchanged", async () => {
    await approveDraftUnedited(first.versionId, first.userId);
    const baseItems = await dbClient.checklistItem.findMany({ where: { versionId: first.versionId }, orderBy: { position: "asc" }, take: 10 });
    const itemB = baseItems.find((i) => i.checkKey === "T06-DB-B")!;
    await dbClient.checklistItem.update({ where: { id: itemB.id }, data: { enabled: false } });
    await dbClient.checklistDeviation.create({
      data: { versionId: first.versionId, itemId: itemB.id, kind: "NOT_APPLICABLE", reason: "No logging here", createdByUserId: first.userId },
    });

    const result = await compileChecklist(
      input(first.projectId, {
        trigger: "false_positive",
        scope: ["T06-DB-A"],
        falsePositive: { checkKey: "T06-DB-A", elementKey: "el-health" },
      })
    );

    expect(compiledKeys()).toEqual(["T06-DB-A"]);
    const version = await dbClient.checklistVersion.findUniqueOrThrow({ where: { id: result.versionId! } });
    expect(version).toMatchObject({ version: 2, status: "DRAFT", baseVersionId: first.versionId, trigger: "false_positive", triggerScope: ["T06-DB-A"] });
    expect(version.compileSummary).not.toBeNull();

    const items = await dbClient.checklistItem.findMany({ where: { versionId: version.id }, orderBy: { position: "asc" }, take: 10 });
    expect(items.map((i) => i.checkKey)).toEqual(KEYS);
    for (const key of ["T06-DB-B", "T06-DB-C"]) {
      const copy = items.find((i) => i.checkKey === key)!;
      const original = baseItems.find((i) => i.checkKey === key)!;
      expect(copy.contentHash).toBe(original.contentHash);
      expect(copy.enabled).toBe(key === "T06-DB-B" ? false : original.enabled);
      expect(copy.id).not.toBe(original.id);
    }
    const deviations = await dbClient.checklistDeviation.findMany({ where: { versionId: version.id }, take: 10 });
    expect(deviations).toHaveLength(1);
    expect(deviations[0]).toMatchObject({ kind: "NOT_APPLICABLE", reason: "No logging here", itemId: items.find((i) => i.checkKey === "T06-DB-B")!.id });

    const scoped = items.find((i) => i.checkKey === "T06-DB-A")!;
    expect(scoped.testCases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "clean", expect: "silent", elementKey: "el-health", file: "src/app/api/health/route.ts" }),
      ])
    );
    expect(result.items.filter((i) => i.copiedFromItemId !== null).map((i) => i.checkKey)).toEqual(["T06-DB-B", "T06-DB-C"]);
    expect(result.summary.attemptsTotal).toBe(1);

    // approveDraftUnedited: v2 APPROVED, v1 SUPERSEDED, a second approval refused.
    await approveDraftUnedited(version.id, first.userId);
    const statuses = await dbClient.checklistVersion.findMany({
      where: { projectId: first.projectId },
      orderBy: { version: "asc" },
      select: { version: true, status: true, approvedByUserId: true },
      take: 10,
    });
    expect(statuses).toEqual([
      { version: 1, status: "SUPERSEDED", approvedByUserId: first.userId },
      { version: 2, status: "APPROVED", approvedByUserId: first.userId },
    ]);
    await expect(approveDraftUnedited(version.id, first.userId)).rejects.toBeInstanceOf(ChecklistApprovalConflictError);
    expect(await dbClient.checklistVersion.count({ where: { projectId: first.projectId, status: "APPROVED" } })).toBe(1);
  });
});

describe("compileChecklist → the project's graph store", () => {
  function buildGraph(dbPath: string, symbol: { path: string; name: string }): void {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL);
               CREATE TABLE symbols (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
                                     start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, exported INTEGER NOT NULL DEFAULT 0);`);
      const fileId = db.prepare("INSERT INTO files (path) VALUES (?)").run(symbol.path).lastInsertRowid;
      db.prepare(
        "INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, 'function', 1, 2, 1)"
      ).run(fileId, symbol.name);
    } finally {
      db.close();
    }
  }

  it("reads the profile symbols and hands the validator the store of the project", async () => {
    const { projectId } = await seedProject();
    const storeDbPath = path.join(cloneBase, "graphs", projectId, "graph.sqlite");
    buildGraph(storeDbPath, { path: "src/app/api/users/route.ts", name: "storeOnlySymbol" });

    await compileChecklist(input(projectId));

    const contexts = mocks.validateCandidate.mock.calls.map((call) => call[1] as ValidationContext);
    expect(contexts.length).toBeGreaterThan(0);
    for (const ctx of contexts) expect(ctx.graphDbPath).toBe(storeDbPath);

    const compilePrompts = mocks.sendQualityPrompt.mock.calls
      .map((call) => call[1] as string)
      .filter((user) => user.includes('"task": "compile-check"'));
    expect(compilePrompts.length).toBeGreaterThan(0);
    for (const prompt of compilePrompts) {
      expect(prompt).toContain("storeOnlySymbol function src/app/api/users/route.ts");
    }
  });
});
