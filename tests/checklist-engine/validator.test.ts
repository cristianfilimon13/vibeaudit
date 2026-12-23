/**
 * The compile validator against the REAL pinned Opengrep
 * binary, on `tests/fixtures/checklist/validator/repo` (3 guarded routes, 1
 * without). Mutants run on a trial copy under a temp CLONE_BASE_DIR; the test
 * proves the fixture tree is byte-identical afterwards.
 * Run: npx vitest run -c vitest.checklist-engine.config.ts tests/checklist-engine/validator.test.ts
 */
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listRepoFiles } from "@/lib/audit/context-builder";
import { createTrialCopy, type TrialCopy } from "@/lib/checklist/compile/trial-copy";
import { validateCandidate, type ValidationContext } from "@/lib/checklist/compile/validator";
import { computeElementKey } from "@/lib/checklist/element-key";

import {
  baseCandidate,
  HEALTH_ROUTE,
  LITERAL_RULE,
  REAL_CITATION,
  REJECTED_CASES,
  USERS_ROUTE,
} from "../fixtures/checklist/validator/cases";

const REPO = path.resolve(__dirname, "../fixtures/checklist/validator/repo");

let cloneBase: string;
let previousCloneBase: string | undefined;
let trial: TrialCopy;
let ctx: ValidationContext;
let fixtureFingerprint: string;

async function fingerprintTree(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of await listRepoFiles(root)) {
    const full = path.join(root, file);
    hash.update(`${file}\0${statSync(full).mtimeMs}\0`);
    hash.update(readFileSync(full));
  }
  return hash.digest("hex");
}

beforeAll(async () => {
  previousCloneBase = process.env.CLONE_BASE_DIR;
  cloneBase = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-validator-"));
  process.env.CLONE_BASE_DIR = cloneBase;
  fixtureFingerprint = await fingerprintTree(REPO);
  const files = await listRepoFiles(REPO);
  trial = await createTrialCopy(REPO, files, "validator-test");
  ctx = { repoPath: REPO, trialDir: trial.dir, files, graphDbPath: null };
});

afterAll(async () => {
  await trial?.dispose();
  rmSync(cloneBase, { recursive: true, force: true });
  if (previousCloneBase === undefined) delete process.env.CLONE_BASE_DIR;
  else process.env.CLONE_BASE_DIR = previousCloneBase;
});

describe("validateCandidate — real Opengrep", () => {
  it("accepts the correct rule pair: mutant detected, the unguarded route fails the trial", async () => {
    const result = await validateCandidate(baseCandidate(), ctx);

    expect(result.rejectedBy).toBeNull();
    expect(result.ok).toBe(true);
    expect(result.inventoryValid).toBe(true);
    expect(result.inventoryRuleId).toBe("sec-api-auth.inventory");
    expect(result.violationRuleId).toBe("sec-api-auth.violation");
    expect(result.flags).toEqual([]);
    expect(result.trialResult).toMatchObject({
      status: "FAIL",
      elementsExamined: 5,
      elementsExpected: 4,
      mutantDetected: true,
    });
    expect(result.trialResult.failures).toHaveLength(1);
    expect(result.trialResult.failures[0]).toMatchObject({
      filePath: HEALTH_ROUTE,
      lineNumber: 2,
      elementKey: computeElementKey({ filePath: HEALTH_ROUTE, symbol: "GET", firstLine: "" }),
    });
    expect(result.testCases).toEqual([
      expect.objectContaining({ kind: "mutant", file: USERS_ROUTE, expect: "fire", status: "validated" }),
      expect.objectContaining({ kind: "clean", file: USERS_ROUTE, patch: null, expect: "silent", status: "validated" }),
    ]);
  });

  it.each(REJECTED_CASES)("rejects: $name → $rejectedBy", async ({ candidate, rejectedBy }) => {
    const result = await validateCandidate(candidate, ctx);

    expect(result.ok).toBe(false);
    expect(result.rejectedBy).toBe(rejectedBy);
    expect(result.feedback.trim()).not.toBe("");
  });

  it("rejects a rule that fires on an element contested as a false positive", async () => {
    const healthKey = computeElementKey({ filePath: HEALTH_ROUTE, symbol: "GET", firstLine: "" });
    const result = await validateCandidate(
      baseCandidate({
        extraCleanCases: [
          { kind: "clean", file: HEALTH_ROUTE, patch: null, elementKey: healthKey, expect: "silent", status: "missing" },
        ],
      }),
      ctx
    );

    expect(result.rejectedBy).toBe("CLEAN_CASE_FIRED");
    expect(result.feedback).toContain(HEALTH_ROUTE);
  });

  it("flags a literal outside allowedLiterals, and accepts it once allowed", async () => {
    const flagged = await validateCandidate(baseCandidate({ ruleYaml: LITERAL_RULE }), ctx);
    expect(flagged.ok).toBe(true);
    expect(flagged.flags).toContain("LITERAL_IN_PATTERN");
    expect(flagged.feedback).toContain('"admin"');

    const allowed = await validateCandidate(
      baseCandidate({ ruleYaml: LITERAL_RULE, allowedLiterals: ["admin"] }),
      ctx
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.flags).not.toContain("LITERAL_IN_PATTERN");
  });

  it("flags LOW_COVERAGE when the independent source counts far more elements", async () => {
    const result = await validateCandidate(
      baseCandidate({ elementSource: { kind: "glob", pattern: "**/*", countAtCompile: 0 } }),
      ctx
    );
    // 5 handlers examined vs 7 files: at or above half, so no flag.
    expect(result.flags).not.toContain("LOW_COVERAGE");

    const low = await validateCandidate(
      baseCandidate({
        ruleYaml: LITERAL_RULE.split('include: ["src/app/api/**/route.ts"]').join('include: ["src/app/api/users/route.ts"]'),
        mutant: {
          file: USERS_ROUTE,
          find: "  const session = await requireAuth(req);\n",
          replace: '  const session = { userId: "anonymous" };\n',
        },
        allowedLiterals: ["admin"],
      }),
      ctx
    );
    expect(low.ok).toBe(true);
    expect(low.trialResult.elementsExamined).toBe(1);
    expect(low.flags).toContain("LOW_COVERAGE");
  });

  it("accepts an invariant whose citation exists verbatim", async () => {
    const result = await validateCandidate(
      baseCandidate({ origin: "INVARIANT", citations: [REAL_CITATION] }),
      ctx
    );
    expect(result.ok).toBe(true);
  });

  it("JUDGED: only the independent count and the citations run", async () => {
    const result = await validateCandidate(
      baseCandidate({
        class: "JUDGED",
        ruleYaml: null,
        mutant: null,
        question: "Does this handler check the caller's identity before reading data?",
        origin: "INVARIANT",
        citations: [REAL_CITATION],
      }),
      ctx
    );
    expect(result.ok).toBe(true);
    expect(result.inventoryRuleId).toBeNull();
    expect(result.trialResult).toEqual({
      status: "CANNOT_EVALUATE",
      elementsExamined: 4,
      elementsExpected: 4,
      failures: [],
      mutantDetected: null,
    });
  });

  it("leaves the real fixture tree untouched and reverts every mutant in the trial copy", async () => {
    expect(await fingerprintTree(REPO)).toBe(fixtureFingerprint);
    expect(readFileSync(path.join(trial.dir, USERS_ROUTE), "utf8")).toBe(
      readFileSync(path.join(REPO, USERS_ROUTE), "utf8")
    );
    expect(trial.dir.startsWith(path.join(cloneBase, "checklist-trials") + path.sep)).toBe(true);
  });
});

describe("validateCandidate — trial failure snippets", () => {
  // The unguarded route gets a long line whose connection string starts just
  // before the 8 000-character snippet cap. Cut first, the userinfo would lose
  // its `@` and pass the redaction half-written.
  const SNIPPET_CAP = 8_000;
  const SECRET = "postgres://admin_user:hunter2pass@db.internal:5432/app";
  const ROUTE_HEAD = 'export async function GET() {\n  const note = "';
  const LINE_HEAD = `${"x".repeat(SNIPPET_CAP - 25 - ROUTE_HEAD.length - 1)} `;

  let leakyRepo: string;
  let leakyTrial: TrialCopy;
  let leakyCtx: ValidationContext;

  beforeAll(async () => {
    leakyRepo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-validator-redaction-"));
    cpSync(REPO, leakyRepo, { recursive: true });
    writeFileSync(
      path.join(leakyRepo, HEALTH_ROUTE),
      `// Validator fixture — the one route without the guard.\n${ROUTE_HEAD}${LINE_HEAD}${SECRET}";\n  return Response.json({ ok: true, note });\n}\n`
    );
    const files = await listRepoFiles(leakyRepo);
    leakyTrial = await createTrialCopy(leakyRepo, files, "validator-redaction-test");
    leakyCtx = { repoPath: leakyRepo, trialDir: leakyTrial.dir, files, graphDbPath: null };
  });

  afterAll(async () => {
    await leakyTrial?.dispose();
    if (leakyRepo) rmSync(leakyRepo, { recursive: true, force: true });
  });

  it("masks a secret on the 8 000-character cut of a failure snippet", async () => {
    const result = await validateCandidate(baseCandidate(), leakyCtx);

    const failure = result.trialResult.failures.find((entry) => entry.filePath === HEALTH_ROUTE);
    expect(failure).toBeDefined();
    const snippet = failure?.snippet ?? "";
    expect(snippet).toHaveLength(SNIPPET_CAP);
    expect(snippet).toBe(`${ROUTE_HEAD}${LINE_HEAD}postgres://***REDACTED***`);
    expect(snippet).not.toContain("admin_user");
    expect(snippet).not.toContain("hunter2pass");
  });
});

describe("validateCandidate — paths outside the repo", () => {
  const OUTSIDE_QUOTE = "Every route is public.";

  let linkedRepo: string;
  let outside: string;
  let linkedCtx: ValidationContext;

  beforeAll(async () => {
    linkedRepo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-validator-linked-"));
    outside = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-validator-outside-"));
    cpSync(REPO, linkedRepo, { recursive: true });
    writeFileSync(path.join(outside, "rules.md"), `${OUTSIDE_QUOTE}\n`);
    symlinkSync(path.join(outside, "rules.md"), path.join(linkedRepo, "RULES.md"));
    // The walker skips the symlink: the list names a file that a symlink replaced after the walk.
    const files = [...(await listRepoFiles(linkedRepo)), "RULES.md"];
    linkedCtx = { repoPath: linkedRepo, trialDir: trial.dir, files, graphDbPath: null };
  });

  afterAll(() => {
    if (linkedRepo) rmSync(linkedRepo, { recursive: true, force: true });
    if (outside) rmSync(outside, { recursive: true, force: true });
  });

  it("does not read a citation through a symlink out of the repo", async () => {
    const result = await validateCandidate(
      baseCandidate({
        class: "JUDGED",
        ruleYaml: null,
        mutant: null,
        question: "Does this handler check the caller's identity before reading data?",
        origin: "INVARIANT",
        citations: [{ file: "RULES.md", line: 1, quote: OUTSIDE_QUOTE }],
      }),
      linkedCtx
    );

    expect(result.ok).toBe(false);
    expect(result.rejectedBy).toBe("NO_SOURCE");
    expect(result.feedback).toContain("RULES.md:1");
  });
});
