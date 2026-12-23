import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AuditDomain, Prisma } from "@/generated/prisma";
import { dbClient } from "../setup";

// Bug: each writer of the overall grade counted the domains in its own way. A
// domain that failed or left no result got lost, and a failed domain with a
// static finding got a grade. The writers run here on real, committed rows,
// because refinement opens its own transaction. The checkout and the reviewer
// are stand-ins.

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/audit/models", () => ({ getQualityModel: () => "claude-sonnet-4-6" }));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli" }),
}));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => true }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
const getAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/helpers")>()),
  getAuthSession,
}));

const pipelineState = vi.hoisted(() => ({ fails: false }));
vi.mock("@/lib/audit/refinement/pipeline", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/refinement/pipeline")>();
  const { ALL_RULES } = await import("@/lib/audit/refinement/rules/registry");
  return {
    ...original,
    runPipeline: (_rules: unknown, ctx: Parameters<typeof original.runPipeline>[1]) => {
      if (pipelineState.fails) throw new Error("The engine stopped");
      return original.runPipeline(ALL_RULES.filter(({ phase }) => phase === "scoring"), ctx);
    },
  };
});

import { NextRequest } from "next/server";
import { GET as getRunFindings } from "@/app/api/runs/[id]/findings/route";
import { rescoreAfterReconcile } from "@/lib/audit/lineage/reconcile-scoring";
import { refineAuditRun } from "@/lib/audit/refinement";
import { computeRunOverallGrade } from "@/lib/audit/run-overall-grade";
import { cleanupEffort } from "@/lib/findings/grade";

// Each case makes tens of round trips, and the machine can be busy.
const TIMEOUT_MS = 30_000;

const FINISHED_AT = new Date("2026-12-16T10:00:00.000Z");

const UNGRADED = {
  gradeRefined: null,
  scoreRefined: null,
  cleanupEffort: null,
  refinedSeverityCounts: null,
};

/** The columns an older rule wrote on a failed domain with one HIGH finding. */
const STALE_GRADE = {
  gradeRefined: "D",
  scoreRefined: 60,
  cleanupEffort: "S",
  refinedSeverityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
};

async function seedRun(phasePlan?: AuditDomain[][]) {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({
    data: { email: `overall-grade-${suffix}@example.com` },
  });
  // Cascades project → run → results → findings.
  onTestFinished(async () => {
    await dbClient.user.delete({ where: { id: user.id } });
  });
  const project = await dbClient.project.create({
    data: {
      userId: user.id,
      name: "Overall grade",
      slug: `overall-grade-${suffix}`,
      repoPath: "/tmp/vibeaudit-overall-grade",
    },
  });
  return dbClient.auditRun.create({
    data: {
      projectId: project.id,
      slug: "2026-12-16",
      status: "COMPLETED",
      completedAt: FINISHED_AT,
      phasePlan,
      // A grade from before this step: a partial run must lose it.
      overallGradeRefined: "A",
      overallCleanupEffort: "XS",
    },
  });
}

// `(domain, version)` is unique, and one test can seed the same domain twice. The
// rows are committed, so each process starts from its own number.
let promptVersion = 100_000_000 + Math.floor(Math.random() * 9_000) * 100_000;

async function seedResult(
  auditRunId: string,
  domain: AuditDomain,
  overrides: Partial<Prisma.AuditResultUncheckedCreateInput> = {},
) {
  const prompt = await dbClient.auditPrompt.create({
    data: {
      domain,
      name: `${domain} overall grade`,
      content: "prompt",
      version: promptVersion++,
    },
  });
  onTestFinished(async () => {
    await dbClient.auditPrompt.delete({ where: { id: prompt.id } });
  });
  return dbClient.auditResult.create({
    data: {
      auditRunId,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: "# Report",
      gradeRefined: "A",
      findingsCompleteAt: FINISHED_AT,
      ...overrides,
    },
  });
}

/** Live SECURITY results of `count` prompt versions, all with the same fields. */
async function seedVersions(
  auditRunId: string,
  count: number,
  overrides: Partial<Prisma.AuditResultCreateManyInput>,
) {
  const base = 1_000_000_000 + Math.floor(Math.random() * 100_000) * 2_000;
  const prompts = await dbClient.auditPrompt.createManyAndReturn({
    data: Array.from({ length: count }, (_, index) => ({
      domain: "SECURITY" as const, name: "Another version", content: "prompt", version: base + index,
    })),
    select: { id: true, version: true },
  });
  onTestFinished(async () => {
    await dbClient.auditPrompt.deleteMany({ where: { id: { in: prompts.map(({ id }) => id) } } });
  });
  await dbClient.auditResult.createMany({
    data: prompts.map((prompt) => ({
      auditRunId,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: "# Report",
      findingsCompleteAt: FINISHED_AT,
      ...overrides,
    })),
  });
}

function seedFailedResult(
  auditRunId: string,
  domain: AuditDomain,
  overrides: Partial<Prisma.AuditResultUncheckedCreateInput> = {},
) {
  return seedResult(auditRunId, domain, {
    markdownRaw: `# ${domain} Audit Failed\n\nError: Domain audit failed.`,
    gradeRefined: null,
    findingsCompleteAt: null,
    ...overrides,
  });
}

function seedFinding(
  auditResultId: string,
  overrides: Partial<Prisma.FindingUncheckedCreateInput> = {},
) {
  return dbClient.finding.create({
    data: {
      auditResultId,
      severity: "HIGH",
      category: "Dependencies",
      title: "No lockfile",
      description: "The project has no lockfile.",
      fingerprint: crypto.randomUUID(),
      ...overrides,
    },
  });
}

function seedFindings(
  auditResultId: string,
  severity: Prisma.FindingCreateManyInput["severity"],
  count: number,
) {
  return dbClient.finding.createMany({
    data: Array.from({ length: count }, () => ({
      auditResultId,
      severity,
      category: "Dependencies",
      title: "Seeded finding",
      description: "One of many.",
      fingerprint: crypto.randomUUID(),
    })),
  });
}

const readRun = (id: string) =>
  dbClient.auditRun.findUniqueOrThrow({
    where: { id },
    select: { overallGradeRefined: true, overallCleanupEffort: true, gradingModel: true },
  });

const readResult = (id: string) =>
  dbClient.auditResult.findUniqueOrThrow({
    where: { id },
    select: {
      gradeRefined: true, scoreRefined: true, cleanupEffort: true, refinedSeverityCounts: true,
    },
  });

/** One domain with a grade, and one failed domain with a static finding. */
async function seedPartialRun(
  failedOverrides?: Partial<Prisma.AuditResultUncheckedCreateInput>,
) {
  const run = await seedRun([["SECURITY"], ["DEPENDENCIES"]]);
  const security = await seedResult(run.id, "SECURITY", { gradeRefined: "B" });
  await seedFinding(security.id, { severity: "LOW" });
  const failed = await seedFailedResult(run.id, "DEPENDENCIES", failedOverrides);
  const staticFinding = await seedFinding(failed.id, { source: "STATIC_ANALYZER" });
  return { run, security, failed, staticFinding };
}

async function expectFailedDomainUngraded({
  run, security, failed, staticFinding,
}: Awaited<ReturnType<typeof seedPartialRun>>) {
  expect(await readResult(failed.id)).toEqual(UNGRADED);
  expect(await readRun(run.id)).toEqual({
    overallGradeRefined: null, overallCleanupEffort: null, gradingModel: "ceiling_v1",
  });
  expect(await readResult(security.id)).toMatchObject({ gradeRefined: "B" });
  expect(
    await dbClient.finding.findUniqueOrThrow({ where: { id: staticFinding.id } }),
  ).toMatchObject({ status: "OPEN", visibleInReport: true, deletedAt: null });
}

/** The re-score runs inside the reconcile transaction. */
const rescore = (runId: string) =>
  dbClient.$transaction((tx) => rescoreAfterReconcile(tx, runId), { timeout: TIMEOUT_MS });

beforeEach(() => {
  pipelineState.fails = false;
});

describe("a failed domain with a static finding", { timeout: TIMEOUT_MS }, () => {
  const storedGrades = [
    ["no stored grade", {}],
    ["a grade from an older rule", STALE_GRADE],
  ] as const;

  it.each(storedGrades)("has no grade after refinement, with %s", async (_label, stored) => {
    const seeded = await seedPartialRun(stored);

    expect(await refineAuditRun(seeded.run.id)).toMatchObject({ status: "COMPLETED" });

    await expectFailedDomainUngraded(seeded);
    // The telemetry shows no grade that the run does not have.
    const { summary } = await dbClient.auditRefinementRun.findUniqueOrThrow({
      where: { auditRunId: seeded.run.id },
    });
    expect(summary).toMatchObject({ overallGradeRefined: null, overallCleanupEffort: null });
  });

  it("loses a stale grade when the refinement engine fails", async () => {
    const seeded = await seedPartialRun(STALE_GRADE);
    pipelineState.fails = true;

    expect(await refineAuditRun(seeded.run.id)).toMatchObject({ status: "FAILED" });

    await expectFailedDomainUngraded(seeded);
  });

  it.each(storedGrades)(
    "has no grade after the reconcile re-score, with %s",
    async (_label, stored) => {
      const seeded = await seedPartialRun(stored);

      await rescore(seeded.run.id);

      await expectFailedDomainUngraded(seeded);
    },
  );
});

// Controls: a run with a grade for every domain keeps its overall grade.
describe("a complete run", { timeout: TIMEOUT_MS }, () => {
  it.each([
    ["refinement", refineAuditRun],
    ["the reconcile re-score", rescore],
  ])("gets the grade of its worst domain from %s", async (_label, write) => {
    const run = await seedRun([["SECURITY"], ["DEPENDENCIES"]]);
    await seedResult(run.id, "SECURITY");
    const dependencies = await seedResult(run.id, "DEPENDENCIES");
    await seedFinding(dependencies.id);

    await write(run.id);

    expect(await readResult(dependencies.id)).toMatchObject({
      gradeRefined: "D", cleanupEffort: "S",
    });
    expect(await readRun(run.id)).toEqual({
      overallGradeRefined: "D", overallCleanupEffort: "XS", gradingModel: "ceiling_v1",
    });
  });
});

// The first 5,000 rows are INFO findings: a grade on those alone reads as clean.
describe("a run with more than 5,000 findings", { timeout: TIMEOUT_MS }, () => {
  it("counts every finding in the grade and the effort", async () => {
    const run = await seedRun([["SECURITY"]]);
    const security = await seedResult(run.id, "SECURITY");
    await seedFindings(security.id, "INFO", 5000);
    await seedFindings(security.id, "CRITICAL", 50);
    const counts = { CRITICAL: 50, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 5000 };

    await rescore(run.id);

    expect(await readResult(security.id)).toMatchObject({
      gradeRefined: "E", refinedSeverityCounts: counts,
    });
    expect(await readRun(run.id)).toMatchObject({
      overallGradeRefined: "E", overallCleanupEffort: cleanupEffort(counts, "overall"),
    });
    expect(cleanupEffort(counts, "overall")).not.toBe(
      cleanupEffort({ ...counts, CRITICAL: 0 }, "overall"),
    );
  });
});

describe("computeRunOverallGrade", { timeout: TIMEOUT_MS }, () => {
  const compute = (runId: string) => computeRunOverallGrade(dbClient, runId);
  const NO_GRADE = { overallGradeRefined: null, overallCleanupEffort: null };

  it("grades a complete run on its worst domain and only on the findings that count", async () => {
    const run = await seedRun([["SECURITY"], ["DEPENDENCIES"]]);
    const security = await seedResult(run.id, "SECURITY", { gradeRefined: "C" });
    // A result from before the refined grade has only the raw one.
    await seedResult(run.id, "DEPENDENCIES", { grade: "B", gradeRefined: null, findingsCompleteAt: null });
    await seedFinding(security.id, { severity: "MEDIUM" });
    for (const overrides of [
      { visibleInReport: false },
      { status: "FALSE_POSITIVE" },
      { status: "ACCEPTED_RISK" },
      { deletedAt: FINISHED_AT },
    ] as const) {
      // Fifty CRITICAL findings would raise the effort if one of these counted.
      await dbClient.finding.createMany({
        data: Array.from({ length: 50 }, () => ({
          auditResultId: security.id,
          severity: "CRITICAL" as const,
          category: "Access",
          title: "Does not count",
          description: "Outside the grade.",
          fingerprint: crypto.randomUUID(),
          ...overrides,
        })),
      });
    }

    expect(await compute(run.id)).toMatchObject({
      coverage: { basis: "plan", planned: 2, evaluated: 2, complete: true },
      overallGradeRefined: "C",
      overallCleanupEffort: "XS",
    });
    // It only reads: the stored grade is the caller's to write.
    expect(await readRun(run.id)).toMatchObject({ overallGradeRefined: "A" });
  });

  it("gives no grade to a run with a planned domain that has no result", async () => {
    const run = await seedRun([["SECURITY"], ["DEPENDENCIES"]]);
    await seedResult(run.id, "SECURITY");
    // A soft-deleted result does not stand for its domain.
    await seedResult(run.id, "DEPENDENCIES", { deletedAt: FINISHED_AT });

    expect(await compute(run.id)).toEqual({
      coverage: {
        basis: "plan",
        planned: 2,
        evaluated: 1,
        notEvaluated: [{ domain: "DEPENDENCIES", outcome: "MISSING" }],
        complete: false,
      },
      ...NO_GRADE,
    });
  });

  it("reads the newest result of a domain, with its findings alone", async () => {
    const run = await seedRun([["SECURITY"]]);
    const older = await seedResult(run.id, "SECURITY", {
      gradeRefined: "E", createdAt: new Date("2026-12-16T09:00:00.000Z"),
    });
    await dbClient.finding.createMany({
      data: Array.from({ length: 50 }, () => ({
        auditResultId: older.id,
        severity: "CRITICAL" as const,
        category: "Access",
        title: "Replaced",
        description: "On the replaced result.",
        fingerprint: crypto.randomUUID(),
      })),
    });
    await seedResult(run.id, "SECURITY", {
      gradeRefined: "B", createdAt: new Date("2026-12-16T11:00:00.000Z"),
    });

    expect(await compute(run.id)).toMatchObject({
      coverage: { planned: 1, evaluated: 1 },
      overallGradeRefined: "B",
      overallCleanupEffort: "XS",
    });
  });

  it("grades a failed domain's run once a newer audit of that domain finished", async () => {
    const run = await seedRun([["SECURITY"], ["DEPENDENCIES"]]);
    await seedResult(run.id, "SECURITY");
    await seedFailedResult(run.id, "DEPENDENCIES", {
      createdAt: new Date("2026-12-16T09:00:00.000Z"),
    });
    expect(await compute(run.id)).toMatchObject(NO_GRADE);

    await seedResult(run.id, "DEPENDENCIES", {
      gradeRefined: "D", createdAt: new Date("2026-12-16T11:00:00.000Z"),
    });
    expect(await compute(run.id)).toMatchObject({
      coverage: { complete: true }, overallGradeRefined: "D",
    });
  });

  it("uses the domains of the results on a run without a plan", async () => {
    const run = await seedRun();
    expect(await compute(run.id)).toMatchObject({
      coverage: { basis: "rows", planned: 0, complete: false }, ...NO_GRADE,
    });

    await seedResult(run.id, "SECURITY", { gradeRefined: "B" });
    expect(await compute(run.id)).toMatchObject({
      coverage: { basis: "rows", planned: 1, complete: true }, overallGradeRefined: "B",
    });
  });

  it("reads the newest result of a domain that has more than 100 live ones", async () => {
    const run = await seedRun([["SECURITY"]]);
    await seedVersions(run.id, 100, {
      gradeRefined: "E", createdAt: new Date("2026-12-16T09:00:00.000Z"),
    });
    await seedResult(run.id, "SECURITY", {
      gradeRefined: "B", createdAt: new Date("2026-12-16T11:00:00.000Z"),
    });

    expect(await compute(run.id)).toMatchObject({
      coverage: { planned: 1, evaluated: 1 }, overallGradeRefined: "B",
    });
  });

  it("refuses a soft-deleted run", async () => {
    const run = await seedRun([["SECURITY"]]);
    await seedResult(run.id, "SECURITY");
    await dbClient.auditRun.update({ where: { id: run.id }, data: { deletedAt: FINISHED_AT } });

    await expect(compute(run.id)).rejects.toThrow(`Audit run ${run.id} not found`);
  });

  it("refuses a run that does not exist", async () => {
    await expect(compute("no-such-run")).rejects.toThrow("Audit run no-such-run not found");
  });
});

// A limit on the results of a run dropped the only result of its other domain.
describe("a domain with 1,000 results newer than the other domain", { timeout: TIMEOUT_MS }, () => {
  const older = { createdAt: new Date("2026-12-16T09:00:00.000Z") };

  async function seedManyVersions() {
    const run = await seedRun([["SECURITY"]]);
    await seedVersions(run.id, 1000, {
      gradeRefined: "A", createdAt: new Date("2026-12-16T11:00:00.000Z"),
    });
    return run;
  }

  it("keeps the failure of the other domain in the coverage", async () => {
    const run = await seedManyVersions();
    await seedFailedResult(run.id, "DEVOPS", older);

    expect(await computeRunOverallGrade(dbClient, run.id)).toMatchObject({
      coverage: { planned: 2, evaluated: 1, notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }] },
      overallGradeRefined: null,
    });
  });

  it("re-scores the other domain after the reconcile", async () => {
    const run = await seedManyVersions();
    const devops = await seedResult(run.id, "DEVOPS", older);
    await seedFinding(devops.id, { severity: "CRITICAL" });

    await rescore(run.id);

    expect(await readResult(devops.id)).toMatchObject({ gradeRefined: "E" });
    expect(await readRun(run.id)).toMatchObject({ overallGradeRefined: "E" });
  });

  it("lists the findings of the other domain", async () => {
    const run = await seedManyVersions();
    const devops = await seedResult(run.id, "DEVOPS", older);
    const finding = await seedFinding(devops.id);
    const { project } = await dbClient.auditRun.findUniqueOrThrow({
      where: { id: run.id },
      select: { project: { select: { userId: true } } },
    });
    getAuthSession.mockResolvedValue({ user: { id: project.userId, isSuperAdmin: false } });

    const response = await getRunFindings(
      new NextRequest(`http://localhost/api/runs/${run.id}/findings`),
      { params: Promise.resolve({ id: run.id }) },
    );

    expect(await response.json()).toMatchObject({
      data: [{ id: finding.id }], pagination: { total: 1 },
    });
  });
});
