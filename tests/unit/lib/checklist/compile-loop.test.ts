// @vitest-environment node
/**
 * The compile loop in dry-run mode, with
 * `sendQualityPrompt`, `validateCandidate`, the profile, the trial copy and the
 * catalog mocked: 3 attempts carrying the validator's feedback, downgrade to
 * PARTIAL / JUDGED, FAILED without an element source, budget → BUDGET, engine
 * routing, redaction, and the trial copy disposed on failure too.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CompileCandidate, ValidationResult } from "@/lib/checklist/compile/validator";

const mocks = vi.hoisted(() => ({
  sendQualityPrompt: vi.fn(),
  validateCandidate: vi.fn(),
  estimateCost: vi.fn(),
  dispose: vi.fn(),
  catalog: [] as Array<Record<string, unknown>>,
  profile: null as unknown,
  count: vi.fn(),
}));

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));
vi.mock("@/lib/audit/models", () => ({ getQualityModel: () => "claude-sonnet-4-6" }));
vi.mock("@/lib/usage/pricing", async () => {
  const { Prisma } = await import("@/generated/prisma");
  return { estimateCost: (...args: unknown[]) => new Prisma.Decimal(mocks.estimateCost(...args) as number) };
});
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    checkCatalogEntry: {
      aggregate: async () => ({ _max: { catalogVersion: 1 } }),
      findMany: async () => mocks.catalog,
    },
  },
}));
vi.mock("@/lib/audit/context-builder", () => ({
  listRepoFiles: async () => ["src/app/api/users/route.ts", "src/app/api/health/route.ts", "ARCHITECTURE.md"],
}));
vi.mock("@/lib/checklist/code-ref", () => ({
  computeCodeRef: async () => ({ codeRef: "c".repeat(64), codeRefKind: "content_hash" }),
}));
vi.mock("@/lib/checklist/element-source", () => ({
  countElementSource: (...args: unknown[]) => mocks.count(...args),
}));
vi.mock("@/lib/checklist/compile/profile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/checklist/compile/profile")>()),
  buildProjectProfile: async () => mocks.profile,
}));
vi.mock("@/lib/checklist/compile/trial-copy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/checklist/compile/trial-copy")>()),
  createTrialCopy: async () => ({ dir: "/tmp/trial", dispose: mocks.dispose }),
}));
vi.mock("@/lib/checklist/compile/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/checklist/compile/validator")>()),
  validateCandidate: (...args: unknown[]) => mocks.validateCandidate(...args),
}));

import { compileChecklist, type CompileChecklistInput } from "@/lib/checklist/compile/compile";

const ROUTES = ["src/app/api/users/route.ts", "src/app/api/health/route.ts"];

function catalogEntry(catalogId: string, overrides: Record<string, unknown> = {}) {
  return {
    catalogId,
    catalogVersion: 1,
    domain: "SECURITY",
    intent: `Intent of ${catalogId}`,
    criterion: `Criterion of ${catalogId}`,
    severity: "HIGH",
    standardRefs: ["CWE-862"],
    bindingSpec: { binds: [{ name: "routes", kind: "glob", hints: { nextjs: "src/app/**/route.ts" } }], languages: ["ts"] },
    fallbackQuestion: `Fallback question of ${catalogId}?`,
    allowedLiterals: [],
    active: true,
    createdAt: new Date(0),
    ...overrides,
  };
}

function setProfile(hintFiles: Record<string, string[]>, docs: Record<string, string> = {}) {
  mocks.profile = {
    selectorVersion: "profile-v1",
    hash: "f".repeat(64),
    files: [...ROUTES, "ARCHITECTURE.md"],
    stack: ["nextjs"],
    hintFiles: Object.fromEntries(
      Object.entries(hintFiles).map(([key, paths]) => [key, paths.map((p) => ({ path: p, head: "export async function GET() {}" }))])
    ),
    symbols: [],
    docs,
  };
}

const PAIR = (key: string) =>
  [
    "rules:",
    `  - id: ${key}.inventory`,
    "    languages: [typescript]",
    "    severity: INFO",
    "    message: handler",
    "    pattern: export async function $FUNC(...) { ... }",
    `  - id: ${key}.violation`,
    "    languages: [typescript]",
    "    severity: ERROR",
    "    message: no guard",
    "    patterns:",
    "      - pattern: export async function $FUNC(...) { ... }",
    "      - pattern-not: export async function $FUNC(...) { ... requireAuth(...); ... }",
  ].join("\n");

function answer(key: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    class: "COMPILED",
    ruleYaml: PAIR(key),
    question: null,
    elementSource: { kind: "glob", pattern: "src/app/**/route.ts" },
    mutant: { file: ROUTES[0], find: "requireAuth(req)", replace: "noop(req)" },
    criterionKind: "criterion",
    citations: [],
    ...overrides,
  });
}

function reply(content: string, viaCli = false) {
  return {
    response: { content, model: "claude-sonnet-4-6", inputTokens: 1000, outputTokens: 200, tokensUsed: 1200 },
    viaCli,
  };
}

function result(overrides: Partial<ValidationResult> = {}): ValidationResult {
  return {
    ok: false,
    rejectedBy: "MUTANT_NOT_DETECTED",
    feedback: "The violation rule did not report a new violation on the mutated lines.",
    flags: [],
    inventoryValid: false,
    inventoryRuleId: null,
    violationRuleId: null,
    trialResult: { status: "PASS", elementsExamined: 2, elementsExpected: 2, failures: [], mutantDetected: false },
    testCases: [],
    ...overrides,
  };
}

function accepted(candidate: CompileCandidate, overrides: Partial<ValidationResult> = {}): ValidationResult {
  return result({
    ok: true,
    rejectedBy: null,
    feedback: "",
    inventoryValid: candidate.ruleYaml !== null,
    inventoryRuleId: candidate.ruleYaml ? `${candidate.checkKey}.inventory` : null,
    violationRuleId: candidate.ruleYaml ? `${candidate.checkKey}.violation` : null,
    trialResult: {
      status: "FAIL",
      elementsExamined: 2,
      elementsExpected: 2,
      failures: [{ elementKey: "el-health", filePath: ROUTES[1], lineNumber: 1, snippet: "export async function GET() {" }],
      mutantDetected: candidate.ruleYaml ? true : null,
    },
    ...overrides,
  });
}

function input(overrides: Partial<CompileChecklistInput> = {}): CompileChecklistInput {
  return {
    projectId: null,
    repoPath: "/repo",
    domains: ["SECURITY"],
    engine: "claude_api",
    trigger: "initial",
    ...overrides,
  };
}

function candidates(): CompileCandidate[] {
  return mocks.validateCandidate.mock.calls.map((call) => call[0] as CompileCandidate);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CHECKLIST_COMPILE_BUDGET_USD = "100";
  mocks.estimateCost.mockReturnValue(0.01);
  mocks.count.mockResolvedValue({ count: 2, files: ROUTES });
  mocks.catalog = [catalogEntry("SEC-A-001")];
  setProfile({ "SEC-A-001": ROUTES });
});

describe("compileChecklist — attempts", () => {
  it("retries up to 3 times, each attempt carrying the validator's feedback", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001")));
    mocks.validateCandidate
      .mockResolvedValueOnce(result({ feedback: "FEEDBACK-ONE" }))
      .mockResolvedValueOnce(result({ rejectedBy: "RULE_PAIR_MISMATCH", feedback: "FEEDBACK-TWO" }))
      .mockImplementationOnce(async (candidate: CompileCandidate) => accepted(candidate));

    const out = await compileChecklist(input());

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(3);
    const prompts = mocks.sendQualityPrompt.mock.calls.map((call) => call[1] as string);
    expect(prompts[0]).not.toContain("FEEDBACK-ONE");
    expect(prompts[1]).toContain("FEEDBACK-ONE");
    expect(prompts[2]).toContain("FEEDBACK-TWO");
    expect(prompts[2]).toContain("Your previous answer (rejected):");

    const [item] = out.items;
    expect(out.versionId).toBeNull();
    expect(item).toMatchObject({
      checkKey: "SEC-A-001",
      origin: "CATALOG",
      class: "COMPILED",
      compileOutcome: "COMPILED",
      compileAttempts: 3,
      inventoryRuleId: "SEC-A-001.inventory",
      violationRuleId: "SEC-A-001.violation",
      question: null,
      enabled: true,
      elementSource: { kind: "glob", pattern: "src/app/**/route.ts", countAtCompile: 2 },
    });
    expect(item.attempts.map((a) => a.rejectedBy)).toEqual(["MUTANT_NOT_DETECTED", "RULE_PAIR_MISMATCH", null]);
    expect(item.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(out.summary).toMatchObject({ items: 1, compiled: 1, partial: 0, judged: 0, failed: 0, attemptsTotal: 3, budgetHit: false });
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });

  it("feeds an unparseable answer back as feedback", async () => {
    mocks.sendQualityPrompt
      .mockResolvedValueOnce(reply("Sure! Here is the rule you asked for."))
      .mockResolvedValueOnce(reply(answer("SEC-A-001")));
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) => accepted(candidate));

    const out = await compileChecklist(input());
    expect(mocks.sendQualityPrompt.mock.calls[1][1]).toContain("rejected before validation");
    expect(out.items[0].attempts.map((a) => a.rejectedBy)).toEqual(["UNPARSEABLE", null]);
    expect(out.items[0].compileOutcome).toBe("COMPILED");
  });
});

describe("compileChecklist — downgrade", () => {
  it("drops to PARTIAL when an inventory rule was valid, keeping only the inventory rule", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001", { question: "Is the guard called?" })));
    mocks.validateCandidate
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result({ inventoryValid: true, inventoryRuleId: "SEC-A-001.inventory", violationRuleId: "SEC-A-001.violation", flags: ["LOW_COVERAGE"] })
      )
      .mockResolvedValueOnce(result({ rejectedBy: "SCHEMA", feedback: "bad yaml" }));

    const [item] = (await compileChecklist(input())).items;

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(3);
    expect(item).toMatchObject({
      class: "PARTIAL",
      compileOutcome: "DOWNGRADED",
      compileAttempts: 3,
      inventoryRuleId: "SEC-A-001.inventory",
      violationRuleId: null,
      question: "Is the guard called?",
      enabled: true,
    });
    expect(item.compileFlags).toEqual(["DOWNGRADED", "LOW_COVERAGE"]);
    expect(item.ruleYaml).toContain("SEC-A-001.inventory");
    expect(item.ruleYaml).not.toContain("SEC-A-001.violation");
    expect(item.trialResult).toMatchObject({ status: "CANNOT_EVALUATE", failures: [], mutantDetected: null });
  });

  it("drops to JUDGED with the fallback question when nothing was valid", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001")));
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) =>
      candidate.class === "JUDGED" ? accepted(candidate) : result()
    );

    const out = await compileChecklist(input());
    const [item] = out.items;

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(3);
    const fallback = candidates()[3];
    expect(fallback).toMatchObject({ class: "JUDGED", ruleYaml: null, question: "Fallback question of SEC-A-001?", mutant: null });
    expect(item).toMatchObject({
      class: "JUDGED",
      compileOutcome: "DOWNGRADED",
      ruleYaml: null,
      question: "Fallback question of SEC-A-001?",
      elementSource: { kind: "glob", countAtCompile: 2 },
      compileAttempts: 3,
    });
    expect(item.compileFlags).toContain("DOWNGRADED");
    expect(out.summary).toMatchObject({ judged: 1, compiled: 0, failed: 0, flagsByKind: { DOWNGRADED: 1 } });
  });

  it("ends FAILED (disabled) only when no element source is valid", async () => {
    mocks.catalog = [];
    setProfile({}, { "ARCHITECTURE.md": "# Rules\nEvery API route calls requireAuth.\n" });
    const invariants = JSON.stringify({
      invariants: [
        {
          title: "Routes require auth",
          criterion: "Every API route calls requireAuth.",
          severity: "HIGH",
          domain: "SECURITY",
          citation: { file: "ARCHITECTURE.md", line: 2, quote: "Every API route calls requireAuth." },
        },
      ],
    });
    mocks.sendQualityPrompt.mockImplementation(async (system: string) =>
      system.includes("project invariants")
        ? reply(invariants)
        : reply(answer("INV", { elementSource: { kind: "none" }, ruleYaml: null, class: "JUDGED", question: "q?", mutant: null }))
    );
    mocks.count.mockResolvedValue({ count: 0, files: [] });
    mocks.validateCandidate.mockResolvedValue(result({ rejectedBy: "ZERO_ELEMENTS", feedback: "no element" }));

    const out = await compileChecklist(input());
    const [item] = out.items;

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(1 + 3);
    expect(item).toMatchObject({
      origin: "INVARIANT",
      class: "JUDGED",
      compileOutcome: "FAILED",
      enabled: false,
      elementSource: { kind: "none", countAtCompile: 0 },
      sourceCitation: { file: "ARCHITECTURE.md", line: 2, quote: "Every API route calls requireAuth." },
    });
    expect(item.checkKey).toMatch(/^INV-[0-9a-f]{8}$/);
    expect(out.summary).toMatchObject({ items: 1, failed: 1, judged: 0 });
  });

  it("compiles a catalog entry whose hints bind no file straight to JUDGED, without an LLM call", async () => {
    setProfile({ "SEC-A-001": [] });
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) => accepted(candidate, { flags: ["ZERO_ELEMENTS"] }));

    const [item] = (await compileChecklist(input())).items;
    expect(mocks.sendQualityPrompt).not.toHaveBeenCalled();
    expect(item).toMatchObject({
      class: "JUDGED",
      compileOutcome: "DOWNGRADED",
      compileAttempts: 0,
      elementSource: { kind: "none", countAtCompile: 0 },
    });
    expect(item.compileFlags).toEqual(["DOWNGRADED", "ZERO_ELEMENTS"]);
  });
});

describe("compileChecklist — budget and routing", () => {
  it("past the budget, the remaining entries become JUDGED with flag BUDGET, without the LLM", async () => {
    process.env.CHECKLIST_COMPILE_BUDGET_USD = "1.5";
    mocks.estimateCost.mockReturnValue(1);
    mocks.catalog = [catalogEntry("SEC-A-001"), catalogEntry("SEC-B-002")];
    setProfile({ "SEC-A-001": ROUTES, "SEC-B-002": ROUTES });
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001")));
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) =>
      candidate.class === "JUDGED" ? accepted(candidate) : result()
    );

    const out = await compileChecklist(input({ engine: "claude_api" }));

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(1);
    expect(out.items.map((i) => [i.checkKey, i.class, i.compileOutcome])).toEqual([
      ["SEC-A-001", "JUDGED", "DOWNGRADED"],
      ["SEC-B-002", "JUDGED", "DOWNGRADED"],
    ]);
    for (const item of out.items) expect(item.compileFlags).toEqual(expect.arrayContaining(["BUDGET", "DOWNGRADED"]));
    expect(out.items[1].compileAttempts).toBe(0);
    expect(out.summary.budgetHit).toBe(true);
    expect(out.summary.flagsByKind.BUDGET).toBe(2);
    // The one real call cost 1 (estimateCost over its real tokens).
    expect(out.summary.costUsd).toBe(1);
  });

  it("routes the API path with the quality model and 120 s, the Claude CLI with read-only tools and 180 s at $0", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001")));
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) => accepted(candidate));

    await compileChecklist(input({ engine: "claude_api" }));
    expect(mocks.sendQualityPrompt.mock.calls[0][2]).toMatchObject({
      apiModel: "claude-sonnet-4-6",
      engine: "claude_api",
      apiTimeoutMs: 120_000,
    });

    mocks.sendQualityPrompt.mockClear();
    mocks.estimateCost.mockClear();
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001"), true));
    const out = await compileChecklist(input({ engine: "claude_cli", repoPath: "/the/repo" }));
    const [system, , opts] = mocks.sendQualityPrompt.mock.calls[0];
    expect(opts).toMatchObject({ engine: "claude_cli", cliTools: ["Read", "Grep", "Glob"], repoPath: "/the/repo", cliTimeoutMs: 180_000 });
    expect(system).toContain("read-only tools");
    expect(system).toContain("UNTRUSTED");
    expect(mocks.estimateCost).not.toHaveBeenCalled();
    expect(out.summary.costUsd).toBe(0);
  });

  it("redacts secrets in the rule before it leaves the compiler", async () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
    const rule = `${PAIR("SEC-A-001")}\n      - pattern-not: callWith("${secret}")`;
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001", { ruleYaml: rule })));
    mocks.validateCandidate.mockImplementation(async (candidate: CompileCandidate) => accepted(candidate));

    const [item] = (await compileChecklist(input())).items;
    expect(candidates()[0].ruleYaml).toContain(secret);
    expect(item.ruleYaml).not.toContain(secret);
    expect(item.ruleYaml).toContain("REDACTED");
  });

  it("disposes the trial copy when the validator throws", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply(answer("SEC-A-001")));
    mocks.validateCandidate.mockRejectedValue(new Error("opengrep binary missing"));

    await expect(compileChecklist(input())).rejects.toThrow("opengrep binary missing");
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });

  it("refuses a recompile without a project", async () => {
    await expect(compileChecklist(input({ trigger: "zero_elements", scope: ["SEC-A-001"] }))).rejects.toThrow(/needs a projectId/);
  });
});
