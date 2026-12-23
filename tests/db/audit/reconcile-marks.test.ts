import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileCrossRun } from "@/lib/audit/lineage/reconcile";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { assignFindingFingerprints } from "@/lib/audit/fingerprint";
import { comparativeRuns } from "../helpers/reconcile";
import { dbClient } from "../setup";

// A user can change the destination after planning and before the transaction.
const beforeApply = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/lib/prisma", async () => {
  const { dbClient: db } = await import("../setup");
  return {
    prisma: new Proxy(db, {
      get(target, key) {
        if (key !== "$transaction") return Reflect.get(target, key);
        return async (apply: Parameters<typeof db.$transaction>[0]) => {
          await beforeApply();
          return db.$transaction(apply);
        };
      },
    }),
  };
});
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: vi.fn() }));
vi.mock("@/lib/audit/lineage/match-cache", () => ({
  getMatchCacheKey: () => "mock-cache", readMatchCache: async () => null, writeMatchCache: vi.fn(),
}));

const read = (id: string) => dbClient.finding.findUniqueOrThrow({ where: { id } });

type ComparativeRun = Awaited<ReturnType<typeof comparativeRuns>>["fresh"];

/** Two findings with different IDs, the same title and the same file: two rows, one lineage key. */
async function pairOnOneKey({ result, finding }: ComparativeRun) {
  const place = { filePath: "src/api.ts", title: "Missing check" };
  const [first, second] = assignFindingFingerprints(result.id, "LLM", [
    { ...place, findingRef: "M-01" },
    { ...place, findingRef: "C-01" },
  ]);
  return [
    await finding({ ...place, findingRef: "M-01", severity: "MEDIUM", fingerprint: first }),
    await finding({ ...place, findingRef: "C-01", severity: "CRITICAL", fingerprint: second }),
  ];
}

describe("comparative triage and scoring", () => {
  beforeEach(() => beforeApply.mockReset());

  it.each(["FALSE_POSITIVE", "ACCEPTED_RISK"] as const)(
    "clears the last CRITICAL from both grades when it inherits %s", async (status) => {
      const { prev, fresh } = await comparativeRuns();
      await prev.finding({ status });
      const target = await fresh.finding({ severity: "CRITICAL" });
      const where = { id: fresh.result.id };
      await dbClient.auditResult.update({
        where,
        data: {
          grade: null, findingsCompleteAt: new Date(),
          markdownRaw: '# Report\nThe UI displays “Audit Failed”.',
          gradeRefined: "E", cleanupEffort: "S",
          refinedSeverityCounts: { CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
        },
      });
      await reconcileCrossRun(fresh.run.id);
      expect(await read(target.id)).toMatchObject({ status, visibleInReport: true });
      expect(await dbClient.auditResult.findUniqueOrThrow({ where })).toMatchObject({
        gradeRefined: "A", cleanupEffort: "XS",
        refinedSeverityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
      });
      expect(await dbClient.auditRun.findUniqueOrThrow({ where: { id: fresh.run.id } })).toMatchObject({
        overallGradeRefined: "A", overallCleanupEffort: "XS",
      });
    }
  );

  it.each(["FALSE_POSITIVE", "ACCEPTED_RISK"] as const)("keeps a failed domain ungraded after its last static finding inherits %s", async (status) => {
    const { prev, fresh } = await comparativeRuns();
    await prev.finding({ status, source: "STATIC_ANALYZER" });
    const target = await fresh.finding({ severity: "CRITICAL", source: "STATIC_ANALYZER" });
    const where = { id: fresh.result.id };
    await dbClient.auditResult.update({
      where,
      data: {
        grade: null, findingsCompleteAt: null,
        markdownRaw: "# SECURITY Audit Failed\n\nError: Audit failed.",
        gradeRefined: "E", cleanupEffort: "S",
        refinedSeverityCounts: { CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
      },
    });
    await reconcileCrossRun(fresh.run.id);
    expect(await read(target.id)).toMatchObject({ status, source: "STATIC_ANALYZER" });
    expect(await dbClient.auditResult.findUniqueOrThrow({ where })).toMatchObject({
      gradeRefined: null, cleanupEffort: null, refinedSeverityCounts: null,
    });
    expect(await dbClient.auditRun.findUniqueOrThrow({ where: { id: fresh.run.id } })).toMatchObject({
      overallGradeRefined: null,
    });
  });

  it("moves a visible FP twice and always links the immediately preceding finding", async () => {
    const { prev, fresh, next } = await comparativeRuns();
    const original = await prev.finding({ status: "FALSE_POSITIVE" });
    const second = await fresh.finding({ severity: "LOW" });
    expect(await reconcileCrossRun(fresh.run.id)).toMatchObject({ newCount: 0 });
    expect(await read(second.id)).toMatchObject({
      status: "FALSE_POSITIVE", visibleInReport: true, markMovedFromId: original.id,
    });

    const third = await next(fresh.run.id);
    const last = await third.finding({ severity: "CRITICAL" });
    const summary = await reconcileCrossRun(third.run.id);
    expect(summary).toMatchObject({ newCount: 0 });
    expect(await reconcileCrossRun(third.run.id)).toEqual(summary);
    expect(await read(last.id)).toMatchObject({
      status: "FALSE_POSITIVE", visibleInReport: true, markMovedFromId: second.id, lineageStatus: null,
    });
  });

  it("keeps legacy accepted marks, carries live links and lets stale or mismatched entries through", async () => {
    const { prev, fresh, project } = await comparativeRuns();
    const cases = [
      { title: "Legacy", moves: true, legacy: true },
      { title: "Live", moves: true },
      { title: "Expired", moves: false, expiresAt: new Date(0) },
      { title: "Deleted", moves: false, deletedAt: new Date() },
      { title: "Other category", moves: false, category: "Other" },
      { title: "Other raw path", moves: false, filePath: "./src/api.ts" },
    ];
    const checks = [];
    for (const entry of cases) {
      const risk = entry.legacy ? null : await dbClient.acceptedRisk.create({
        data: {
          projectId: project.id, title: entry.title, arId: entry.title, domains: [],
          expiresAt: entry.expiresAt, deletedAt: entry.deletedAt,
        },
      });
      const source = await prev.finding({
        status: "ACCEPTED_RISK", acceptedRiskId: risk?.id, title: entry.title, filePath: entry.filePath ?? null,
      });
      const target = await fresh.finding({
        title: entry.title, filePath: entry.filePath ? "src/api.ts" : null, category: entry.category ?? "Security",
      });
      checks.push({ source, target, moves: entry.moves });
    }
    expect(await reconcileCrossRun(fresh.run.id)).toMatchObject({ newCount: 4 });
    for (const { source, target, moves } of checks) {
      expect(await read(target.id), target.title).toMatchObject({
        status: moves ? "ACCEPTED_RISK" : "OPEN",
        acceptedRiskId: moves ? source.acceptedRiskId : null,
        markMovedFromId: moves ? source.id : null,
        lineageStatus: moves ? null : "NEW",
        visibleInReport: true,
      });
    }
  });

  it("persists the highest effective severity exactly once and grades the visible RESOLVED row", async () => {
    const { prev, fresh } = await comparativeRuns();
    const origin = await prev.finding({ severity: "MEDIUM", status: "RESOLVED" });
    const newRow = await fresh.finding({ severity: "CRITICAL", description: "New wording" });
    await fresh.finding({ title: "Other issue", status: "RESOLVED", reviewedSeverity: "LOW" });
    await fresh.finding({ title: "Filtered", visibleInReport: false });
    await fresh.finding({ title: "Fixed", status: "FIXED" });
    await fresh.finding({ title: "Deleted", deletedAt: new Date() });
    expect(await reconcileCrossRun(fresh.run.id)).toMatchObject({ carriedCount: 1 });
    expect(await read(newRow.id)).toMatchObject({ visibleInReport: false });
    const copy = await dbClient.finding.findFirstOrThrow({
      where: { auditResultId: fresh.result.id, lineageStatus: "CARRIED_OVER" },
    });
    expect(copy).toMatchObject({
      status: "OPEN", severity: "MEDIUM", reviewedSeverity: "CRITICAL", description: origin.description,
    });
    expect(await dbClient.auditResult.findUniqueOrThrow({ where: { id: fresh.result.id } })).toMatchObject({
      gradeRefined: "E",
      refinedSeverityCounts: { CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 1, INFO: 0 },
    });
    expect(await dbClient.auditRun.findUniqueOrThrow({ where: { id: fresh.run.id } })).toMatchObject({
      overallGradeRefined: "E",
    });
  });

  it("keeps two new findings on one lineage key as two NEW rows with one lineage", async () => {
    const { fresh } = await comparativeRuns();
    const pair = await pairOnOneKey(fresh);
    expect(await reconcileCrossRun(fresh.run.id)).toMatchObject({ newCount: 2, carriedCount: 0 });
    const [first, second] = await Promise.all(pair.map(({ id }) => read(id)));
    for (const row of [first, second]) {
      expect(row).toMatchObject({ status: "OPEN", lineageStatus: "NEW", visibleInReport: true });
    }
    expect(first.lineageId).not.toBeNull();
    expect(second.lineageId).toBe(first.lineageId);
  });

  it("carries two findings on one lineage key as one copy at the highest severity", async () => {
    const { fresh, next } = await comparativeRuns();
    await pairOnOneKey(fresh);
    await reconcileCrossRun(fresh.run.id);

    const third = await next(fresh.run.id);
    // The run finds the problem again, so no re-check call is needed.
    const again = await third.finding({ severity: "LOW" });
    expect(await reconcileCrossRun(third.run.id)).toMatchObject({ newCount: 0, carriedCount: 1 });
    expect(await read(again.id)).toMatchObject({ visibleInReport: false });
    const visible = await dbClient.finding.findMany({
      where: { auditResultId: third.result.id, visibleInReport: true, deletedAt: null },
    });
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({ status: "OPEN", lineageStatus: "CARRIED_OVER" });
    expect(visible[0].reviewedSeverity ?? visible[0].severity).toBe("CRITICAL");
  });

  it("leaves a target marked FIXED between planning and persistence untouched", async () => {
    const { prev, fresh } = await comparativeRuns();
    await prev.finding({ status: "FALSE_POSITIVE" });
    const target = await fresh.finding();
    beforeApply.mockImplementationOnce(async () => {
      await dbClient.finding.update({ where: { id: target.id }, data: { status: "FIXED" } });
    });
    await reconcileCrossRun(fresh.run.id);
    expect(await read(target.id)).toMatchObject({
      status: "FIXED", visibleInReport: true, markMovedFromId: null, lineageStatus: null,
    });
  });

  it("persists no mark, score, or summary on a canceled run", async () => {
    const { prev, fresh } = await comparativeRuns();
    await prev.finding({ status: "FALSE_POSITIVE" });
    const target = await fresh.finding();
    beforeApply.mockImplementationOnce(async () => {
      await dbClient.auditRun.update({ where: { id: fresh.run.id }, data: { status: "CANCELED" } });
    });
    await expect(reconcileCrossRun(fresh.run.id)).rejects.toBeInstanceOf(AuditCanceledError);
    expect(await read(target.id)).toEqual(target);
    expect(await dbClient.auditRun.findUniqueOrThrow({ where: { id: fresh.run.id } })).toMatchObject({
      status: "CANCELED", reconciledAt: null, comparisonSummary: null, overallGradeRefined: null,
    });
  });
});
