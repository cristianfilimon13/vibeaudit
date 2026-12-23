/**
 * The writes of the compiled branch against the real DB:
 *   - one CheckResult per item, evidence redacted and capped;
 *   - the COMPILED AuditResult of a domain: grade from the open failures,
 *     checklistSummary, redacted scorecard body;
 *   - one mirrored CHECKLIST finding per failed element, unique on its
 *     fingerprint (a duplicate element never trips the live unique index),
 *     VERIFIED, secret redacted, an exempt element ACCEPTED_RISK;
 *   - CheckResult.auditResultId set.
 * Rows use AuditPrompt version 9082 (inactive) and are removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { CheckEvidenceEntry, ChecklistFindingMetadata } from "@/lib/checklist/types";

import { dbClient } from "../setup";

const mocks = vi.hoisted(() => ({ sendQualityPrompt: vi.fn() }));

vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: mocks.sendQualityPrompt }));
vi.mock("@/lib/audit/models", () => ({ getQualityModel: () => "claude-sonnet-4-6" }));
vi.mock("@/lib/prisma", async () => {
  const setup = await import("../setup");
  return { prisma: setup.dbClient };
});
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { hashElementContent } from "@/lib/checklist/judge/elements";
import { createJudgeSession } from "@/lib/checklist/judge/judge";
import { checklistFingerprint } from "@/lib/checklist/run/fingerprint";
import { persistCheckResult, persistCompiledDomain, persistObservations, type RunItem } from "@/lib/checklist/run/persist";

const PROMPT_VERSION = 9082;
const SECRET = "SERVICE_TOKEN=plainvalue123";
const userIds: string[] = [];
const promptIds: string[] = [];

type Seed = {
  projectId: string;
  auditRunId: string;
  checklistRunId: string;
  promptId: string;
  acceptedRiskId: string;
  items: { compiled: RunItem; judged: RunItem; na: RunItem };
};

function entry(elementKey: string, filePath: string, verdict: CheckEvidenceEntry["verdict"], snippet: string): CheckEvidenceEntry {
  return { elementKey, filePath, lineNumber: 3, snippet, verdict, exempt: false };
}

async function seed(): Promise<Seed> {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({ data: { email: `t08-${suffix}@example.com` } });
  userIds.push(user.id);
  const project = await dbClient.project.create({
    data: { userId: user.id, name: `T08 ${suffix}`, slug: `t08-${suffix}`, repoPath: "/tmp/t08" },
  });
  const run = await dbClient.auditRun.create({
    data: { projectId: project.id, slug: `t08-${suffix}`, status: "RUNNING", compiledDomains: ["SECURITY"] },
  });
  const prompt =
    (await dbClient.auditPrompt.findUnique({ where: { domain_version: { domain: "SECURITY", version: PROMPT_VERSION } } })) ??
    (await dbClient.auditPrompt.create({
      data: { domain: "SECURITY", version: PROMPT_VERSION, name: "T08 security", content: "x", active: false },
    }));
  if (!promptIds.includes(prompt.id)) promptIds.push(prompt.id);

  const version = await dbClient.checklistVersion.create({
    data: {
      projectId: project.id,
      version: 1,
      status: "APPROVED",
      catalogVersion: 1,
      trigger: "initial",
      codeRef: "a".repeat(40),
      codeRefKind: "git_sha",
    },
  });
  const base = {
    versionId: version.id,
    origin: "CATALOG" as const,
    domain: "SECURITY" as const,
    criterion: "Every route handler checks the session.",
    standardRefs: ["ASVS 4.1.1"],
    elementSource: { kind: "glob", pattern: "src/app/api/**/route.ts", countAtCompile: 3 },
    compileOutcome: "COMPILED" as const,
    contentHash: "c".repeat(64),
  };
  const compiled = await dbClient.checklistItem.create({
    data: { ...base, checkKey: "T08-AUTH", intent: "Routes require auth", severity: "HIGH", class: "COMPILED", position: 0 },
  });
  const judged = await dbClient.checklistItem.create({
    data: { ...base, checkKey: "T08-JUDGED", intent: "Inputs validated", severity: "MEDIUM", class: "JUDGED", position: 1, question: "q?" },
  });
  const na = await dbClient.checklistItem.create({
    data: { ...base, checkKey: "T08-NA", intent: "Not here", severity: "LOW", class: "COMPILED", position: 2 },
  });
  const checklistRun = await dbClient.checklistRun.create({
    data: {
      auditRunId: run.id,
      versionId: version.id,
      engineName: "opengrep",
      engineVersion: "1.30.0",
      engineBinarySha256: "b".repeat(64),
      rulesetHash: "d".repeat(64),
      catalogVersion: 1,
      checklistVersion: 1,
      codeRef: "a".repeat(40),
      codeRefKind: "git_sha",
      judgePromptVersion: "j2",
      scanManifest: { selectorVersion: "walker-v1", filesExpected: 0, filesScanned: 0, skipped: [], errors: [] },
      counts: {},
    },
  });
  const risk = await dbClient.acceptedRisk.create({
    data: { projectId: project.id, arId: "AR-1", title: "Export is internal", domains: ["SECURITY"] },
  });

  const toRunItem = (item: typeof compiled): RunItem => ({
    id: item.id,
    checkKey: item.checkKey,
    domain: item.domain,
    intent: item.intent,
    criterion: item.criterion,
    severity: item.severity,
    class: item.class,
    standardRefs: item.standardRefs,
    position: item.position,
  });
  return {
    projectId: project.id,
    auditRunId: run.id,
    checklistRunId: checklistRun.id,
    promptId: prompt.id,
    acceptedRiskId: risk.id,
    items: { compiled: toRunItem(compiled), judged: toRunItem(judged), na: toRunItem(na) },
  };
}

async function cleanup() {
  const projects = await dbClient.project.findMany({ where: { userId: { in: userIds } }, select: { id: true }, take: 100 });
  const projectIds = projects.map((p) => p.id);
  // ChecklistRun → ChecklistVersion is Restrict: the runs go first.
  await dbClient.checklistRun.deleteMany({ where: { auditRun: { projectId: { in: projectIds } } } });
  await dbClient.checklistVersion.deleteMany({ where: { projectId: { in: projectIds } } });
  await dbClient.project.deleteMany({ where: { id: { in: projectIds } } });
  await dbClient.user.deleteMany({ where: { id: { in: userIds } } });
  await dbClient.auditResult.deleteMany({ where: { auditPromptId: { in: promptIds } } });
  await dbClient.auditPrompt.deleteMany({ where: { id: { in: promptIds } } });
}

let s: Seed;

beforeAll(async () => {
  s = await seed();

  // COMPILED FAIL: health (secret in snippet), export (exempt), and the same
  // health element a second time — the finding must stay unique.
  await persistCheckResult({
    checklistRunId: s.checklistRunId,
    itemId: s.items.compiled.id,
    status: "FAIL",
    reason: null,
    elementsExamined: 3,
    elementsExpected: 3,
    elementsFailed: 2,
    coverageFlag: false,
    carriedFailFromRunId: null,
    evidence: [
      entry("el-users", "src/app/api/users/route.ts", "PASS", "export async function GET(req) {"),
      entry("el-health", "src/app/api/health/route.ts", "FAIL", `const probe = "${SECRET}";`),
      { ...entry("el-export", "src/app/api/export/route.ts", "FAIL", "export async function GET() {"), exempt: true, acceptedRiskId: s.acceptedRiskId },
      entry("el-health", "src/app/api/health/route.ts", "FAIL", `const probe = "${SECRET}";`),
    ],
    durationMs: 12,
  });
  // JUDGED CANNOT_EVALUATE carrying a previous FAIL.
  await persistCheckResult({
    checklistRunId: s.checklistRunId,
    itemId: s.items.judged.id,
    status: "CANNOT_EVALUATE",
    reason: "JUDGE_DISAGREEMENT",
    elementsExamined: 1,
    elementsExpected: 1,
    elementsFailed: 0,
    coverageFlag: false,
    carriedFailFromRunId: "run-previous",
    evidence: [{ ...entry("el-judged", "src/lib/format.ts", "FAIL", "export function formatName"), judgeReason: `leaks ${SECRET}` }],
    durationMs: 5,
  });
  await persistCheckResult({
    checklistRunId: s.checklistRunId,
    itemId: s.items.na.id,
    status: "NOT_APPLICABLE",
    reason: null,
    elementsExamined: 0,
    elementsExpected: null,
    elementsFailed: 0,
    coverageFlag: false,
    carriedFailFromRunId: null,
    evidence: [],
    durationMs: 0,
  });
  await persistObservations({
    checklistRunId: s.checklistRunId,
    itemId: s.items.judged.id,
    domain: "SECURITY",
    observations: [{ title: "Token in code", description: `found ${SECRET}`, filePath: "src/app/api/health/route.ts", lineNumber: 3 }],
  });

  await persistCompiledDomain({
    auditRunId: s.auditRunId,
    checklistRunId: s.checklistRunId,
    prompt: { id: s.promptId, domain: "SECURITY" },
    checklistVersion: 1,
    catalogVersion: 1,
    items: new Map(Object.values(s.items).map((item) => [item.id, item])),
    durationMs: 40,
  });
});

afterAll(async () => {
  await cleanup();
});

describe("persist — compiled domain", () => {
  it("writes one COMPILED AuditResult with the checklist summary and a redacted scorecard", async () => {
    const results = await dbClient.auditResult.findMany({ where: { auditRunId: s.auditRunId, deletedAt: null }, take: 10 });
    expect(results).toHaveLength(1);
    const [result] = results;
    expect(result.mode).toBe("COMPILED");
    expect(result.findingsCompleteAt).toBeInstanceOf(Date);
    expect(result.promptVersion).toBe(1);
    // Open failures: health (HIGH, COMPILED) + the carried judged element (MEDIUM). Export is exempt.
    expect(result.grade).toBe("D");
    expect(result.gradeRefined).toBe("D");
    expect(result.score).toBe(65);
    expect(result.checklistSummary).toEqual({
      pass: 0,
      fail: 1,
      cannotEvaluate: 1,
      notApplicable: 1,
      skipped: 0,
      incomplete: false,
      previousFail: 1,
    });
    expect(result.markdownRaw).toContain("# SECURITY — compiled checklist");
    expect(result.markdownRaw).not.toContain("plainvalue123");
  });

  it("mirrors one finding per failed element, unique on the checklist fingerprint", async () => {
    const findings = await dbClient.finding.findMany({
      where: { auditResult: { auditRunId: s.auditRunId }, deletedAt: null },
      orderBy: { filePath: "asc" },
      take: 20,
    });
    expect(findings.map((f) => f.filePath)).toEqual([
      "src/app/api/export/route.ts",
      "src/app/api/health/route.ts",
      "src/lib/format.ts",
    ]);
    const fingerprints = findings.map((f) => f.fingerprint);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    expect(fingerprints).toContain(checklistFingerprint("T08-AUTH", "el-health"));

    const health = findings.find((f) => f.filePath === "src/app/api/health/route.ts")!;
    expect(health).toMatchObject({
      source: "CHECKLIST",
      category: "SECURITY",
      severity: "HIGH",
      status: "OPEN",
      reviewerVerdict: "VERIFIED",
      lineNumber: 3,
      redactionApplied: true,
    });
    expect(health.codeSnippet).not.toContain("plainvalue123");
    expect(health.codeSnippet).toContain("REDACTED");
    const metadata = health.sourceMetadata as ChecklistFindingMetadata;
    expect(metadata).toEqual({
      checkKey: "T08-AUTH",
      itemId: s.items.compiled.id,
      elementKey: "el-health",
      class: "COMPILED",
      standardRefs: ["ASVS 4.1.1"],
    });

    const exported = findings.find((f) => f.filePath === "src/app/api/export/route.ts")!;
    expect(exported).toMatchObject({ status: "ACCEPTED_RISK", acceptedRiskId: s.acceptedRiskId });

    const carried = findings.find((f) => f.filePath === "src/lib/format.ts")!;
    expect(carried.severity).toBe("MEDIUM");
    // A single-vote judged failure is not VERIFIED.
    expect(carried.reviewerVerdict).toBeNull();
    expect(carried.description).not.toContain("plainvalue123");
    expect((carried.sourceMetadata as ChecklistFindingMetadata).carriedFromCannotEvaluate).toBe(true);
  });

  it("stores redacted, capped evidence and links every CheckResult to the AuditResult", async () => {
    const [result] = await dbClient.auditResult.findMany({ where: { auditRunId: s.auditRunId }, take: 1 });
    const checks = await dbClient.checkResult.findMany({ where: { checklistRunId: s.checklistRunId }, take: 10 });
    expect(checks).toHaveLength(3);
    for (const check of checks) expect(check.auditResultId).toBe(result.id);

    const compiled = checks.find((c) => c.itemId === s.items.compiled.id)!;
    expect(compiled.elementsExempted).toBe(1);
    const evidence = compiled.evidence as CheckEvidenceEntry[];
    // Failed elements first; every entry anchored.
    expect(evidence.map((e) => e.verdict)).toEqual(["FAIL", "FAIL", "FAIL", "PASS"]);
    for (const item of evidence) {
      expect(item.elementKey).toBeTruthy();
      expect(item.filePath).toBeTruthy();
      expect(typeof item.lineNumber).toBe("number");
    }
    expect(JSON.stringify(checks.map((c) => c.evidence))).not.toContain("plainvalue123");
  });

  it("stores observations redacted", async () => {
    const observations = await dbClient.checklistObservation.findMany({
      where: { checklistRunId: s.checklistRunId, title: "Token in code" },
      take: 10,
    });
    expect(observations).toHaveLength(1);
    expect(observations[0].description).not.toContain("plainvalue123");
    expect(observations[0].domain).toBe("SECURITY");
  });

  it("persists a null location for A's reference to B and keeps B's own location", async () => {
    const elements = ["a", "b"].map((key) => {
      const content = `checkSession(); // ${key}`;
      return {
        elementKey: key, filePath: `src/${key}.ts`, lineNumber: 1, startLine: 1, endLine: 1,
        content, contentHash: hashElementContent(content),
      };
    });
    for (const title of ["From A", "From B"]) {
      const observations = [{ title, description: "Session check", filePath: "src/b.ts", lineNumber: 1 }];
      mocks.sendQualityPrompt.mockResolvedValueOnce({
        response: { content: JSON.stringify({ verdict: "PASS", citation: "checkSession()", observations }) },
        viaCli: true,
      });
    }
    const judge = createJudgeSession({
      projectId: s.projectId, engine: "claude_cli", repoPath: "/tmp/t08", budgetUsd: 0, cacheDisabled: true,
    });
    const { id, domain, checkKey, severity, criterion } = s.items.judged;
    const { observations } = await judge.judgeItem({
      checkKey, severity, criterion, question: "q?", itemContentHash: "c".repeat(64), elements,
    });
    await persistObservations({ checklistRunId: s.checklistRunId, itemId: id, domain, observations });
    const stored = await dbClient.checklistObservation.findMany({
      where: { checklistRunId: s.checklistRunId, itemId: id, title: { in: ["From A", "From B"] } },
      select: { title: true, filePath: true, lineNumber: true },
      orderBy: { title: "asc" },
      take: 2,
    });
    expect(stored).toEqual([
      { title: "From A", filePath: null, lineNumber: null },
      { title: "From B", filePath: "src/b.ts", lineNumber: 1 },
    ]);
  });
});
