/**
 * The compiled branch end to end: `runAudit` on the REAL
 * pinned Opengrep binary and the real test database, with only SECURITY in
 * the run's phases and `compiledDomains = ["SECURITY"]`.
 *
 * The fixture (`tests/fixtures/checklist/run/repo`) is copied to a temp dir,
 * where a file over 5 MB is generated; the fixture tree stays byte-identical.
 * The LLM is mocked: the open audit client must never be called, the judge
 * answers from a fixed script. Expected on SECURITY:
 *   - SEC-RUN-AUTH (COMPILED, HIGH) FAIL on health + export — the `nosemgrep`
 *     on export is ignored (reported as a suppression marker); export is an
 *     accepted risk; the health snippet's credential is redacted;
 *   - SEC-RUN-EVAL (COMPILED) PASS;
 *   - SEC-RUN-LIBEVAL (COMPILED, HIGH) CANNOT_EVALUATE / FILE_SKIPPED: the
 *     generated `src/lib/huge-table.ts` is over the scan limit → incomplete;
 *   - SEC-RUN-VALIDATE (PARTIAL) FAIL on health through the judge;
 *   - SEC-RUN-NA NOT_APPLICABLE (deviation); SEC-RUN-ZERO ZERO_ELEMENTS.
 * Run: npx vitest run -c vitest.checklist-engine.config.ts tests/checklist-engine/run-e2e.test.ts
 */
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { CheckEvidenceEntry, ChecklistFindingMetadata, ScanManifest } from "@/lib/checklist/types";

const mocks = vi.hoisted(() => {
  // Judged answers are never cached across test runs: the script below must answer.
  process.env.CHECKLIST_JUDGE_CACHE_DISABLED = "true";
  return {
    sendQualityPrompt: vi.fn(),
    sendPromptViaCli: vi.fn(),
    redis: new Map<string, string>(),
  };
});

// The engine tier has no database by default: this file builds its own client
// on the test database, from TEST_DATABASE_URL or the .env password (the same
// rule as vitest.db.config.ts), without touching process.env.
vi.mock("@/lib/prisma", async () => {
  const fs = await import("node:fs");
  const dotenv = await import("dotenv");
  const { PrismaPg } = await import("@prisma/adapter-pg");
  const { PrismaClient } = await import("@/generated/prisma");
  const envFile = path.resolve(process.cwd(), ".env");
  const fileEnv = fs.existsSync(envFile) ? dotenv.parse(fs.readFileSync(envFile)) : {};
  const password = process.env.POSTGRES_PASSWORD ?? fileEnv.POSTGRES_PASSWORD;
  const url =
    process.env.TEST_DATABASE_URL ??
    fileEnv.TEST_DATABASE_URL ??
    (password ? `postgresql://vibeaudit:${password}@127.0.0.1:5448/vibeaudit_test` : undefined);
  if (!url) throw new Error("run-e2e needs TEST_DATABASE_URL or POSTGRES_PASSWORD (see vitest.db.config.ts)");
  return { prisma: new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 3 }) }) };
});
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: async (key: string) => mocks.redis.get(key) ?? null,
    set: async (key: string, value: string) => {
      mocks.redis.set(key, value);
      return "OK";
    },
  }),
}));
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mocks.sendPromptViaCli(...args),
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli", backend: "claude_cli", source: "database" }),
}));
vi.mock("@/lib/audit/graph/fresh", () => ({ ensureGraphFresh: async () => ({ status: "no-graph" }) }));
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: async () => ({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: () => "",
  findingsForDomain: () => [],
  persistStaticFindingsForResult: async () => 0,
}));
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: async () => {
    throw new Error("phase detection must not run: the project has stored phases");
  },
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: async () => ({ signal: new AbortController().signal, stop: () => undefined }),
  CANCELLATION_POLL_MS: 15_000,
}));

import { prisma } from "@/lib/prisma";
import { runAudit } from "@/lib/audit/runner";
import { materializeFsWorkingCopy } from "@/lib/repo/fs-working-copy";
import { computeElementKey } from "@/lib/checklist/element-key";
import { checklistFingerprint } from "@/lib/checklist/run/fingerprint";

const FIXTURE = path.resolve(__dirname, "../fixtures/checklist/run/repo");
const HUGE_FILE = "src/lib/huge-table.ts";
const HUGE_BYTES = 5_300_000;
const ROUTES = "src/app/api/**/route.ts";
const HANDLER = "export async function $FUNC(...) { ... }";

let workspace: string;
let repo: string;
let fixtureHash: string;
let userId: string;
let projectId: string;
let auditRunId: string;
let createdPromptId: string | null = null;
const items = new Map<string, string>();

function treeHash(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else hash.update(path.relative(root, full)).update("\0").update(readFileSync(full)).update("\0");
    }
  };
  walk(root);
  return hash.digest("hex");
}

function rule(id: string, include: string, body: string, message = "element $FUNC"): string {
  return [
    `  - id: ${id}`,
    "    languages: [typescript]",
    "    severity: WARNING",
    `    message: ${message}`,
    "    paths:",
    `      include: ["${include}"]`,
    body,
  ].join("\n");
}

const inventory = (key: string, include = ROUTES, pattern = HANDLER) =>
  rule(`${key}.inventory`, include, `    pattern: |\n      ${pattern}`);

const AUTH_RULES = [
  "rules:",
  inventory("SEC-RUN-AUTH"),
  rule(
    "SEC-RUN-AUTH.violation",
    ROUTES,
    [
      "    patterns:",
      `      - pattern: |\n          ${HANDLER}`,
      "      - pattern-not: |\n          export async function $FUNC(...) { ... requireAuth(...); ... }",
      "      - pattern-not: |\n          export async function $FUNC(...) { ... $X = await requireAuth(...); ... }",
    ].join("\n")
  ),
].join("\n");

const evalViolation = (key: string, include: string, inside: string) =>
  rule(
    `${key}.violation`,
    include,
    ["    patterns:", `      - pattern-inside: |\n          ${inside}`, "      - pattern: eval(...)"].join("\n")
  );

const EVAL_RULES = ["rules:", inventory("SEC-RUN-EVAL"), evalViolation("SEC-RUN-EVAL", ROUTES, HANDLER)].join("\n");
const LIB_FN = "export function $FUNC(...) { ... }";
const LIBEVAL_RULES = [
  "rules:",
  inventory("SEC-RUN-LIBEVAL", "src/lib/**/*.ts", LIB_FN),
  evalViolation("SEC-RUN-LIBEVAL", "src/lib/**/*.ts", LIB_FN),
].join("\n");
const VALIDATE_RULES = ["rules:", inventory("SEC-RUN-VALIDATE")].join("\n");

function judgeAnswer(userPrompt: string): string {
  const header = JSON.parse(userPrompt.slice(0, userPrompt.indexOf("\n}") + 2)) as { element: { filePath: string } };
  const failing = header.element.filePath === "src/app/api/health/route.ts";
  return JSON.stringify({
    verdict: failing ? "FAIL" : "PASS",
    reason: failing ? "The handler returns data without validating its input." : "Input is validated.",
    citation: "export async function GET(",
    observations: [],
  });
}

async function seed() {
  const suffix = crypto.randomUUID();
  const user = await prisma.user.create({ data: { email: `t08-e2e-${suffix}@example.com` } });
  userId = user.id;
  const project = await prisma.project.create({
    data: {
      userId,
      name: `T08 e2e ${suffix}`,
      slug: `t08-e2e-${suffix}`,
      repoPath: repo,
      repoType: "filesystem",
      config: { auditPhases: { phases: [["SECURITY"]], detectedAt: "2026-09-30T00:00:00.000Z" } },
    },
  });
  projectId = project.id;

  const activeSecurity = await prisma.auditPrompt.findFirst({ where: { domain: "SECURITY", active: true } });
  if (!activeSecurity) {
    const created = await prisma.auditPrompt.create({
      data: { domain: "SECURITY", version: 9083, name: "T08 e2e security", content: "Audit security.", active: true },
    });
    createdPromptId = created.id;
  }

  const version = await prisma.checklistVersion.create({
    data: {
      projectId,
      version: 1,
      status: "APPROVED",
      catalogVersion: 1,
      trigger: "initial",
      codeRef: "0".repeat(64),
      codeRefKind: "content_hash",
    },
  });
  const specs = [
    { checkKey: "SEC-RUN-AUTH", class: "COMPILED", severity: "HIGH", ruleYaml: AUTH_RULES, glob: ROUTES, count: 3 },
    { checkKey: "SEC-RUN-EVAL", class: "COMPILED", severity: "MEDIUM", ruleYaml: EVAL_RULES, glob: ROUTES, count: 3 },
    { checkKey: "SEC-RUN-LIBEVAL", class: "COMPILED", severity: "HIGH", ruleYaml: LIBEVAL_RULES, glob: "src/lib/**/*.ts", count: 2 },
    { checkKey: "SEC-RUN-VALIDATE", class: "PARTIAL", severity: "MEDIUM", ruleYaml: VALIDATE_RULES, glob: ROUTES, count: 3 },
    { checkKey: "SEC-RUN-NA", class: "COMPILED", severity: "LOW", ruleYaml: EVAL_RULES.replaceAll("SEC-RUN-EVAL", "SEC-RUN-NA"), glob: ROUTES, count: 3 },
    { checkKey: "SEC-RUN-ZERO", class: "JUDGED", severity: "LOW", ruleYaml: null, glob: null, count: 0 },
  ] as const;
  for (const [position, spec] of specs.entries()) {
    const item = await prisma.checklistItem.create({
      data: {
        versionId: version.id,
        checkKey: spec.checkKey,
        origin: "CATALOG",
        domain: "SECURITY",
        intent: `Intent ${spec.checkKey}`,
        criterion: `Criterion ${spec.checkKey}`,
        severity: spec.severity,
        class: spec.class,
        standardRefs: ["ASVS 4.1.1"],
        ruleYaml: spec.ruleYaml,
        inventoryRuleId: spec.ruleYaml ? `${spec.checkKey}.inventory` : null,
        violationRuleId: spec.class === "COMPILED" ? `${spec.checkKey}.violation` : null,
        question: spec.class === "COMPILED" ? null : `Does this handler validate its input (${spec.checkKey})?`,
        elementSource: spec.glob
          ? { kind: "glob", pattern: spec.glob, countAtCompile: spec.count }
          : { kind: "none", countAtCompile: 0 },
        compileOutcome: spec.class === "COMPILED" ? "COMPILED" : "DOWNGRADED",
        contentHash: createHash("sha256").update(spec.checkKey).digest("hex"),
        position,
      },
    });
    items.set(spec.checkKey, item.id);
  }
  await prisma.checklistDeviation.create({
    data: {
      versionId: version.id,
      itemId: items.get("SEC-RUN-NA")!,
      kind: "NOT_APPLICABLE",
      reason: "No such surface in this project.",
      createdByUserId: userId,
    },
  });

  const risk = await prisma.acceptedRisk.create({
    data: { projectId, arId: "AR-1", title: "Export is an internal route", domains: ["SECURITY"] },
  });
  const exportFirstLine = readFileSync(path.join(repo, "src/app/api/export/route.ts"), "utf8").split("\n")[1];
  await prisma.acceptedRiskElement.create({
    data: {
      acceptedRiskId: risk.id,
      projectId,
      checkKey: "SEC-RUN-AUTH",
      elementKey: computeElementKey({ filePath: "src/app/api/export/route.ts", symbol: "GET", firstLine: exportFirstLine }),
    },
  });

  const run = await prisma.auditRun.create({
    data: { projectId, slug: `t08-e2e-${suffix}`, engine: "claude_cli", compiledDomains: ["SECURITY"] },
  });
  auditRunId = run.id;
  return risk.id;
}

let acceptedRiskId: string;

beforeAll(async () => {
  fixtureHash = treeHash(FIXTURE);
  workspace = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-checklist-run-"));
  const sources = path.join(workspace, "sources");
  repo = path.join(sources, "repo");
  vi.stubEnv("FS_PROJECT_ROOT", sources);
  vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "true");
  vi.stubEnv("CLONE_BASE_DIR", path.join(workspace, "clones"));
  cpSync(FIXTURE, repo, { recursive: true });
  const row = `  "${"x".repeat(96)}",\n`;
  writeFileSync(
    path.join(repo, HUGE_FILE),
    `export const TABLE = [\n${row.repeat(Math.ceil(HUGE_BYTES / row.length))}];\n`
  );
  mocks.sendQualityPrompt.mockImplementation(async (_system: string, user: string) => ({
    response: { content: judgeAnswer(user), model: "claude-sonnet-5", inputTokens: 0, outputTokens: 0, tokensUsed: 0, durationMs: 1 },
    viaCli: true,
  }));
  mocks.sendPromptViaCli.mockRejectedValue(new Error("the open audit must not run on a compiled domain"));
  acceptedRiskId = await seed();

  // In production the clone worker prepares the copy before runAudit starts.
  await materializeFsWorkingCopy({ projectId, sourcePath: repo, branch: "main" });
  await runAudit(auditRunId);
});

afterAll(async () => {
  if (projectId) {
    await prisma.checklistRun.deleteMany({ where: { auditRun: { projectId } } });
    await prisma.checklistVersion.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
  }
  if (userId) await prisma.user.deleteMany({ where: { id: userId } });
  if (createdPromptId) await prisma.auditPrompt.deleteMany({ where: { id: createdPromptId } });
  await prisma.$disconnect();
  vi.unstubAllEnvs();
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

async function results() {
  const checklistRun = await prisma.checklistRun.findUniqueOrThrow({ where: { auditRunId } });
  const rows = await prisma.checkResult.findMany({ where: { checklistRunId: checklistRun.id }, take: 20 });
  const byKey = new Map(
    rows.map((row) => [[...items.entries()].find(([, id]) => id === row.itemId)![0], row])
  );
  return { checklistRun, byKey };
}

describe("compiled branch end to end", () => {
  it("never called the open audit and reached PARSING", async () => {
    expect(mocks.sendPromptViaCli).not.toHaveBeenCalled();
    const run = await prisma.auditRun.findUniqueOrThrow({ where: { id: auditRunId } });
    expect(run.status).toBe("PARSING");
    expect(run.overallGradeRefined).toBe("D");
  });

  it("writes one COMPLETED ChecklistRun with counts, manifest and the suppression marker", async () => {
    const { checklistRun } = await results();
    expect(checklistRun.status).toBe("COMPLETED");
    expect(checklistRun.engineName).toBe("opengrep");
    expect(checklistRun.engineVersion).toBe("1.30.0");
    expect(checklistRun.codeRefKind).toBe("content_hash");
    expect(checklistRun.incomplete).toBe(true);
    const counts = { pass: 1, fail: 2, notApplicable: 1, cannotEvaluate: 2, skipped: 0 };
    expect(checklistRun.counts).toEqual({ ...counts, byDomain: { SECURITY: counts } });
    expect(checklistRun.judgeCallsCount).toBe(3);

    const manifest = checklistRun.scanManifest as ScanManifest;
    expect(manifest.skipped).toEqual([{ path: HUGE_FILE, reason: "over_max_bytes" }]);
    expect(manifest.filesScanned).toBe(5);
    expect(checklistRun.suppressionMarkers).toEqual([{ path: "src/app/api/export/route.ts", line: 2, marker: "nosemgrep" }]);
  });

  it("FAIL on the unguarded routes, ignoring the nosemgrep, with the export element exempt", async () => {
    const { byKey } = await results();
    const auth = byKey.get("SEC-RUN-AUTH")!;
    expect(auth.status).toBe("FAIL");
    expect(auth.elementsFailed).toBe(2);
    expect(auth.elementsExamined).toBe(3);
    expect(auth.elementsExempted).toBe(1);
    const evidence = auth.evidence as CheckEvidenceEntry[];
    expect(evidence.filter((e) => e.verdict === "FAIL").map((e) => e.filePath).sort()).toEqual([
      "src/app/api/export/route.ts",
      "src/app/api/health/route.ts",
    ]);
    const exported = evidence.find((e) => e.filePath === "src/app/api/export/route.ts")!;
    expect(exported).toMatchObject({ exempt: true, acceptedRiskId });
    const health = evidence.find((e) => e.filePath === "src/app/api/health/route.ts")!;
    expect(health.snippet).not.toContain("plainvalue123");
    for (const entry of evidence) {
      expect(entry.elementKey).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.lineNumber).toBeGreaterThan(0);
    }
  });

  it("PASS, cannot evaluate (file skipped), not applicable and zero elements", async () => {
    const { byKey } = await results();
    expect(byKey.get("SEC-RUN-EVAL")).toMatchObject({ status: "PASS", elementsExamined: 3, elementsExpected: 3 });
    const libeval = byKey.get("SEC-RUN-LIBEVAL")!;
    expect(libeval).toMatchObject({ status: "CANNOT_EVALUATE", cannotEvaluateReason: "FILE_SKIPPED" });
    expect((libeval.evidence as CheckEvidenceEntry[]).map((e) => e.filePath)).toContain(HUGE_FILE);
    expect(byKey.get("SEC-RUN-NA")).toMatchObject({ status: "NOT_APPLICABLE" });
    expect(byKey.get("SEC-RUN-ZERO")).toMatchObject({ status: "CANNOT_EVALUATE", cannotEvaluateReason: "ZERO_ELEMENTS" });
  });

  it("the PARTIAL check goes through the judge", async () => {
    const { byKey } = await results();
    const validate = byKey.get("SEC-RUN-VALIDATE")!;
    expect(validate).toMatchObject({ status: "FAIL", elementsFailed: 1, elementsExamined: 3 });
    const failed = (validate.evidence as CheckEvidenceEntry[]).find((e) => e.verdict === "FAIL")!;
    expect(failed.filePath).toBe("src/app/api/health/route.ts");
    expect(failed.judgeReason).toContain("without validating");
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(3);
  });

  it("writes the COMPILED AuditResult and the mirrored findings", async () => {
    const auditResults = await prisma.auditResult.findMany({ where: { auditRunId, deletedAt: null }, take: 10 });
    expect(auditResults).toHaveLength(1);
    const [result] = auditResults;
    expect(result.mode).toBe("COMPILED");
    expect(result.grade).toBe("D");
    expect(result.checklistSummary).toEqual({
      pass: 1,
      fail: 2,
      cannotEvaluate: 2,
      notApplicable: 1,
      skipped: 0,
      incomplete: true,
      previousFail: 0,
    });
    expect(result.markdownRaw).toContain("SEC-RUN-LIBEVAL");
    expect(result.markdownRaw).not.toContain("plainvalue123");

    const { byKey } = await results();
    for (const row of byKey.values()) expect(row.auditResultId).toBe(result.id);

    const findings = await prisma.finding.findMany({ where: { auditResultId: result.id, deletedAt: null }, take: 20 });
    expect(findings).toHaveLength(3);
    for (const finding of findings) {
      expect(finding.source).toBe("CHECKLIST");
      const metadata = finding.sourceMetadata as ChecklistFindingMetadata;
      expect(finding.fingerprint).toBe(checklistFingerprint(metadata.checkKey, metadata.elementKey));
      expect(finding.codeSnippet ?? "").not.toContain("plainvalue123");
    }
    const authHealth = findings.find(
      (f) => (f.sourceMetadata as ChecklistFindingMetadata).checkKey === "SEC-RUN-AUTH" && f.filePath === "src/app/api/health/route.ts"
    )!;
    expect(authHealth).toMatchObject({ status: "OPEN", severity: "HIGH", reviewerVerdict: "VERIFIED", redactionApplied: true });
    const authExport = findings.find((f) => f.filePath === "src/app/api/export/route.ts")!;
    expect(authExport).toMatchObject({ status: "ACCEPTED_RISK", acceptedRiskId });
    const judged = findings.find((f) => (f.sourceMetadata as ChecklistFindingMetadata).checkKey === "SEC-RUN-VALIDATE")!;
    expect(judged).toMatchObject({ severity: "MEDIUM", reviewerVerdict: null });
  });

  it("leaves the fixture tree unchanged", () => {
    expect(treeHash(FIXTURE)).toBe(fixtureHash);
  });
});
