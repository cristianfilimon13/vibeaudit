/**
 * The compile loop end to end on the REAL pinned Opengrep
 * binary and the real validator, with the LLM mocked by fixed answers, on
 * `tests/fixtures/checklist/validator/repo` (3 guarded routes, 1 without):
 *   - a good rule pair compiles (trial FAIL on the health route, mutant caught);
 *   - a rule that cannot catch its mutant, 3 times, drops to PARTIAL;
 *   - an entry whose hints bind no file goes straight to JUDGED, no LLM call.
 * Dry run: no DB (the catalog read is mocked). The fixture stays byte-identical
 * and the trial copy is removed.
 * Run: npx vitest run -c vitest.checklist-engine.config.ts tests/checklist-engine/compile-e2e.test.ts
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { baseCandidate, GOOD_RULE, REJECTED_CASES, USERS_ROUTE } from "../fixtures/checklist/validator/cases";

const mocks = vi.hoisted(() => ({
  sendQualityPrompt: vi.fn(),
  catalog: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    checkCatalogEntry: {
      aggregate: async () => ({ _max: { catalogVersion: 1 } }),
      findMany: async () => mocks.catalog,
    },
  },
}));

import { listRepoFiles } from "@/lib/audit/context-builder";
import { compileChecklist, type CompileChecklistResult } from "@/lib/checklist/compile/compile";

const REPO = path.resolve(__dirname, "../fixtures/checklist/validator/repo");
const FIXTURE_KEY = "sec-api-auth";
const GOOD_KEY = "SEC-E2E-GOOD";
const BLIND_KEY = "SEC-E2E-BLIND";
const NONE_KEY = "SEC-E2E-NONE";

const BLIND_RULE = REJECTED_CASES.find((c) => c.name === "mutant not detected")!.candidate.ruleYaml!;

function entry(catalogId: string, hint: string) {
  return {
    catalogId,
    catalogVersion: 1,
    domain: "SECURITY",
    intent: `Intent ${catalogId}`,
    criterion: "Every API route handler establishes the caller's identity before any data access.",
    severity: "HIGH",
    standardRefs: ["CWE-306"],
    bindingSpec: { binds: [{ name: "apiRoutes", kind: "glob", hints: { nextjs: hint } }], languages: ["ts"] },
    fallbackQuestion: `Does this handler authenticate the caller (${catalogId})?`,
    allowedLiterals: [],
    active: true,
    createdAt: new Date(0),
  };
}

function answer(checkKey: string, rule: string): string {
  const base = baseCandidate();
  return JSON.stringify({
    class: "COMPILED",
    ruleYaml: rule.split(FIXTURE_KEY).join(checkKey),
    question: null,
    elementSource: { kind: "glob", pattern: "src/app/api/**/route.ts" },
    mutant: base.mutant,
    criterionKind: "criterion",
    citations: [],
  });
}

async function fingerprintTree(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of await listRepoFiles(root)) {
    const full = path.join(root, file);
    hash.update(`${file}\0${statSync(full).mtimeMs}\0`);
    hash.update(readFileSync(full));
  }
  return hash.digest("hex");
}

let cloneBase: string;
let previousCloneBase: string | undefined;
let before: string;
let result: CompileChecklistResult;

beforeAll(async () => {
  previousCloneBase = process.env.CLONE_BASE_DIR;
  cloneBase = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-compile-e2e-"));
  process.env.CLONE_BASE_DIR = cloneBase;
  before = await fingerprintTree(REPO);

  mocks.catalog = [
    entry(BLIND_KEY, "src/app/api/**/route.ts"),
    entry(GOOD_KEY, "src/app/api/**/route.ts"),
    entry(NONE_KEY, "src/app/admin/**/route.ts"),
  ];
  mocks.sendQualityPrompt.mockImplementation(async (_system: string, user: string) => {
    const header = JSON.parse(user.slice(0, user.indexOf("\n}") + 2)) as { check: { checkKey: string } };
    const key = header.check.checkKey;
    return {
      response: { content: answer(key, key === GOOD_KEY ? GOOD_RULE : BLIND_RULE), model: "cli", inputTokens: 0, outputTokens: 0, tokensUsed: 0 },
      viaCli: true,
    };
  });

  result = await compileChecklist({
    projectId: null,
    repoPath: REPO,
    domains: ["SECURITY"],
    engine: "claude_cli",
    trigger: "initial",
  });
});

afterAll(() => {
  rmSync(cloneBase, { recursive: true, force: true });
  if (previousCloneBase === undefined) delete process.env.CLONE_BASE_DIR;
  else process.env.CLONE_BASE_DIR = previousCloneBase;
});

describe("compileChecklist on the real engine", () => {
  it("compiles the good rule pair: trial FAIL on the unguarded route, mutant caught", () => {
    const item = result.items.find((i) => i.checkKey === GOOD_KEY)!;
    expect(item).toMatchObject({
      class: "COMPILED",
      compileOutcome: "COMPILED",
      compileAttempts: 1,
      inventoryRuleId: `${GOOD_KEY}.inventory`,
      violationRuleId: `${GOOD_KEY}.violation`,
      enabled: true,
      elementSource: { kind: "glob", pattern: "src/app/api/**/route.ts", countAtCompile: 4 },
    });
    expect(item.trialResult?.status).toBe("FAIL");
    expect(item.trialResult?.mutantDetected).toBe(true);
    expect(item.trialResult?.elementsExamined).toBe(5);
    expect(item.trialResult?.failures.map((f) => f.filePath)).toEqual(["src/app/api/health/route.ts"]);
    expect(item.testCases).toEqual([
      expect.objectContaining({ kind: "mutant", file: USERS_ROUTE, expect: "fire", status: "validated" }),
      expect.objectContaining({ kind: "clean", file: USERS_ROUTE, expect: "silent", status: "validated" }),
    ]);
  });

  it("drops a rule that never catches its mutant to PARTIAL after 3 attempts", () => {
    const item = result.items.find((i) => i.checkKey === BLIND_KEY)!;
    expect(item).toMatchObject({
      class: "PARTIAL",
      compileOutcome: "DOWNGRADED",
      compileAttempts: 3,
      inventoryRuleId: `${BLIND_KEY}.inventory`,
      violationRuleId: null,
      question: `Does this handler authenticate the caller (${BLIND_KEY})?`,
    });
    expect(item.attempts.map((a) => a.rejectedBy)).toEqual(["MUTANT_NOT_DETECTED", "MUTANT_NOT_DETECTED", "MUTANT_NOT_DETECTED"]);
    expect(item.compileFlags).toContain("DOWNGRADED");
    expect(item.ruleYaml).toContain(`${BLIND_KEY}.inventory`);
    expect(item.ruleYaml).not.toContain(`${BLIND_KEY}.violation`);
  });

  it("sends an entry bound to no file straight to JUDGED, without an LLM call", () => {
    const item = result.items.find((i) => i.checkKey === NONE_KEY)!;
    expect(item).toMatchObject({ class: "JUDGED", compileOutcome: "DOWNGRADED", compileAttempts: 0, ruleYaml: null });
    expect(item.compileFlags).toEqual(["DOWNGRADED", "ZERO_ELEMENTS"]);
    const keys = mocks.sendQualityPrompt.mock.calls.map(
      (call) => (JSON.parse((call[1] as string).slice(0, (call[1] as string).indexOf("\n}") + 2)) as { check: { checkKey: string } }).check.checkKey
    );
    expect(keys).not.toContain(NONE_KEY);
    expect(keys.filter((k) => k === BLIND_KEY)).toHaveLength(3);
  });

  it("summarises the session and leaves no trace on disk", async () => {
    expect(result.versionId).toBeNull();
    expect(result.summary).toMatchObject({ items: 3, compiled: 1, partial: 1, judged: 1, failed: 0, attemptsTotal: 4, budgetHit: false, costUsd: 0 });
    expect(result.items.map((i) => i.position)).toEqual([0, 1, 2]);
    expect(await fingerprintTree(REPO)).toBe(before);
    const trials = path.join(cloneBase, "checklist-trials");
    expect(existsSync(trials) ? readdirSync(trials) : []).toEqual([]);
  });
});
