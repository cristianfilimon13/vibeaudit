import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuditRunStatus } from "@/generated/prisma";
import { dbClient } from "../setup";

// A canceled run is terminal: refinement persists nothing on it. The guard is
// the conditional run-row write inside the refinement transaction, so a cancel
// that lands first rolls back every write of the transaction, findings and
// results included. These tests run on the real test DB in autocommit mode
// (not withTx): persistRefinement opens its own transaction, and the rollback
// is what is under test.

const dbState = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) throw new Error("Real-DB test client is not set");
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli" }),
}));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => true }));
vi.mock("@/lib/audit/refinement/pipeline", () => ({ runPipeline: vi.fn() }));

import { refineAuditRun } from "@/lib/audit/refinement";
import { runPipeline } from "@/lib/audit/refinement/pipeline";
import { persistRefinement } from "@/lib/audit/refinement/persistence";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import {
  buildContext,
  buildFinding,
  buildResult,
} from "../../unit/lib/audit-refinement/test-helpers";

type Seeded = {
  userId: string;
  promptId: string;
  runId: string;
  resultId: string;
  findingId: string;
};

const seeded: Seeded[] = [];

beforeAll(() => {
  dbState.client = dbClient;
});

afterEach(async () => {
  for (const row of seeded.splice(0)) {
    // Cascades project → run → result → findings, and run → refinement run.
    await dbClient.user.deleteMany({ where: { id: row.userId } });
    await dbClient.auditPrompt.deleteMany({ where: { id: row.promptId } });
  }
});

async function seedRun(status: AuditRunStatus): Promise<Seeded> {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({ data: { email: `refine-cancel-${suffix}@example.com` } });
  const project = await dbClient.project.create({
    data: {
      userId: user.id,
      name: `Refine cancel ${suffix}`,
      slug: `refine-cancel-${suffix}`,
      repoPath: "/tmp/vibeaudit-refine-cancel",
    },
  });
  const prompt = await dbClient.auditPrompt.create({
    data: {
      domain: "SECURITY",
      version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Security",
      content: "Audit security",
    },
  });
  const run = await dbClient.auditRun.create({
    data: { projectId: project.id, slug: `refine-cancel-${suffix}`, status, overallGrade: "B" },
  });
  const result = await dbClient.auditResult.create({
    data: {
      auditRunId: run.id,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: "## Grade: B",
      grade: "B",
    },
  });
  const finding = await dbClient.finding.create({
    data: {
      auditResultId: result.id,
      severity: "HIGH",
      category: "Security",
      title: "Leaked token",
      description: "A token is committed",
      fingerprint: `refine-cancel-${suffix}`,
    },
  });
  const row = {
    userId: user.id,
    promptId: prompt.id,
    runId: run.id,
    resultId: result.id,
    findingId: finding.id,
  };
  seeded.push(row);
  return row;
}

// What the reviewer decided: the finding is contradicted and hidden, and the
// domain grade moves from B to A.
function pipelineFor(row: Seeded) {
  const context = buildContext({
    auditRunId: row.runId,
    findings: [
      buildFinding({
        id: row.findingId,
        auditResultId: row.resultId,
        qualityStatus: "CONTRADICTED",
        visibleInReport: false,
        reviewedSeverity: "LOW",
        reviewerVerdict: "CONTRADICTED",
        reviewerReason: "The token is a test fixture",
      }),
    ],
    results: [
      buildResult({
        auditResultId: row.resultId,
        markdownRaw: "## Grade: B",
        markdownRefined: "## Grade: A",
        grade: "B",
        gradeRefined: "A",
      }),
    ],
    telemetry: {
      ...buildContext().telemetry,
      reviewerCallsCount: 1,
      reviewerCostUsd: "0.010",
      summary: { overallGradeRefined: "A" },
    },
  });
  return { context, outcomes: [] };
}

async function snapshot(row: Seeded) {
  const [run, refinementRun, result, finding] = await Promise.all([
    dbClient.auditRun.findUniqueOrThrow({
      where: { id: row.runId },
      select: {
        status: true,
        overallGradeRefined: true,
        overallCleanupEffort: true,
        gradingModel: true,
      },
    }),
    dbClient.auditRefinementRun.findUnique({ where: { auditRunId: row.runId } }),
    dbClient.auditResult.findUniqueOrThrow({
      where: { id: row.resultId },
      select: { gradeRefined: true, markdownRefined: true, refinedAt: true },
    }),
    dbClient.finding.findUniqueOrThrow({
      where: { id: row.findingId },
      select: {
        qualityStatus: true,
        visibleInReport: true,
        reviewedSeverity: true,
        reviewerVerdict: true,
        reviewerReason: true,
      },
    }),
  ]);
  return { run, refinementRun, result, finding };
}

describe("persistRefinement on a terminal run", () => {
  it("stores only public failure text when the quality review fails on create or retry", async () => {
    const row = await seedRun("COMPLETED");
    for (const attempt of [1, 2]) {
      if (attempt === 2) {
        await dbClient.auditRefinementRun.update({
          where: { auditRunId: row.runId },
          data: { errorMessage: "legacy failure /srv/clones/p1" },
        });
      }
      vi.mocked(runPipeline).mockRejectedValueOnce(
        new Error(`review ${attempt} failed in /srv/clones/p1 sk-test1234567890abcdef`)
      );
      expect(await refineAuditRun(row.runId)).toMatchObject({ status: "FAILED" });
      expect((await snapshot(row)).refinementRun).toMatchObject({
        status: "FAILED",
        errorMessage: `Quality review failed. The details are in the server log (run ${row.runId}).`,
      });
    }
  });

  it.each(["CANCELED", "FAILED"] as const)(
    "throws AuditCanceledError on a %s run and rolls every write back",
    async (status) => {
      const row = await seedRun(status);
      const before = await snapshot(row);

      await expect(
        persistRefinement(row.runId, pipelineFor(row), "COMPLETED"),
      ).rejects.toBeInstanceOf(AuditCanceledError);

      const after = await snapshot(row);
      expect(after).toEqual(before);
      expect(after.run.status).toBe(status);
      expect(after.refinementRun).toBeNull();
      expect(after.finding).toEqual({
        qualityStatus: null,
        visibleInReport: true,
        reviewedSeverity: null,
        reviewerVerdict: null,
        reviewerReason: null,
      });
      expect(after.result.refinedAt).toBeNull();
    },
  );

  // A re-run refines a COMPLETED run again: it stays writable.
  it("writes the refinement on a COMPLETED run", async () => {
    const row = await seedRun("COMPLETED");

    await persistRefinement(row.runId, pipelineFor(row), "COMPLETED");

    const after = await snapshot(row);
    expect(after.run).toMatchObject({
      status: "COMPLETED",
      overallGradeRefined: "A",
      gradingModel: "ceiling_v1",
    });
    expect(after.refinementRun).toMatchObject({ status: "COMPLETED", reviewerCallsCount: 1 });
    expect(after.result).toMatchObject({ gradeRefined: "A", markdownRefined: "## Grade: A" });
    expect(after.result.refinedAt).toBeInstanceOf(Date);
    expect(after.finding).toEqual({
      qualityStatus: "CONTRADICTED",
      visibleInReport: false,
      reviewedSeverity: "LOW",
      reviewerVerdict: "CONTRADICTED",
      reviewerReason: "The token is a test fixture",
    });
  });
});
