import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@/generated/prisma";
import { rescoreAfterReconcile } from "@/lib/audit/lineage/reconcile-scoring";
import { severityGroups } from "@tests/helpers/severity-groups";

interface Result {
  id: string;
  grade: string | null;
  gradeRefined: string | null;
  findingsCompleteAt?: Date | null;
}
interface Finding {
  auditResultId: string;
  severity: string;
  reviewedSeverity: string | null;
}

const DOMAINS = ["SECURITY", "PERFORMANCE"] as const;

function makeTx(results: Result[], findings: Finding[]) {
  const resultUpdates: { id: string; data: Record<string, unknown> }[] = [];
  let runUpdate: Record<string, unknown> | null = null;
  const tx = {
    auditResult: {
      findMany: vi.fn(async () =>
        // Both calls return the result rows (with the latest in-memory grades
        // applied via resultUpdates).
        results.map((r, index) => {
          const applied = resultUpdates.find((u) => u.id === r.id);
          return {
            id: r.id,
            grade: r.grade,
            gradeRefined: applied ? (applied.data.gradeRefined as string | null) : r.gradeRefined,
            findingsCompleteAt: r.findingsCompleteAt ?? null,
            createdAt: new Date("2026-12-16T10:00:00.000Z"),
            auditPrompt: { domain: DOMAINS[index] },
          };
        })
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        resultUpdates.push({ id: where.id, data });
        return {};
      }),
    },
    finding: {
      groupBy: vi.fn(async () => severityGroups(findings)),
    },
    auditRun: {
      findUnique: vi.fn(async () => ({ phasePlan: null })),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        runUpdate = data;
        return {};
      }),
    },
  };
  return { tx, resultUpdates, getRunUpdate: () => runUpdate };
}

describe("rescoreAfterReconcile", () => {
  beforeEach(() => vi.clearAllMocks());

  it("grades live visible OPEN and RESOLVED findings on live results of this run", async () => {
    const { tx } = makeTx([], []);
    await rescoreAfterReconcile(tx as never, "run-N");
    expect(tx.finding.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        auditResult: { auditRunId: "run-N", deletedAt: null },
        deletedAt: null,
        visibleInReport: true,
        status: { in: ["OPEN", "RESOLVED"] },
      },
    }));
  });

  it("drops a domain's grade when a HIGH carry-over persists despite a clean fresh scan", async () => {
    const { tx, resultUpdates } = makeTx(
      [{ id: "res-sec", grade: "A", gradeRefined: "A" }],
      [{ auditResultId: "res-sec", severity: "HIGH", reviewedSeverity: null }]
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    const update = resultUpdates.find((u) => u.id === "res-sec");
    expect(update).toBeTruthy();
    expect(update!.data.gradeRefined).toBe("D");
    expect(update!.data.cleanupEffort).toBe("S");
  });

  it("scores a single-critical domain with the ceiling model", async () => {
    const { tx, resultUpdates } = makeTx(
      [{ id: "res-sec", grade: "A", gradeRefined: "A" }],
      [{ auditResultId: "res-sec", severity: "CRITICAL", reviewedSeverity: null }]
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    const update = resultUpdates.find((u) => u.id === "res-sec")!;
    expect(update.data.gradeRefined).toBe("E");
    expect(update.data.cleanupEffort).toBe("S");
  });

  it("keeps medium-only domains at C even when the count is large", async () => {
    const findings = [
      ...Array.from({ length: 10 }, () => ({
        auditResultId: "res-x",
        severity: "MEDIUM",
        reviewedSeverity: null,
      })),
    ];
    const { tx, resultUpdates } = makeTx(
      [{ id: "res-x", grade: "E", gradeRefined: "E" }],
      findings
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    const update = resultUpdates.find((u) => u.id === "res-x")!;
    expect(update.data.gradeRefined).toBe("C");
    expect(update.data.cleanupEffort).toBe("M");
  });

  it("leaves a domain with no grade-bearing findings untouched", async () => {
    const { tx, resultUpdates } = makeTx(
      [{ id: "res-clean", grade: "A", gradeRefined: "A" }],
      []
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    expect(resultUpdates).toHaveLength(0);
  });

  it("recomputes the overall refined grade from updated domain grades", async () => {
    const { tx, getRunUpdate } = makeTx(
      [
        { id: "res-sec", grade: "A", gradeRefined: "A" },
        { id: "res-perf", grade: "A", gradeRefined: "A" },
      ],
      [{ auditResultId: "res-sec", severity: "HIGH", reviewedSeverity: null }]
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    const runUpdate = getRunUpdate();
    expect(runUpdate).toBeTruthy();
    expect(runUpdate).toEqual({
      overallGradeRefined: "D",
      overallCleanupEffort: "XS",
      gradingModel: "ceiling_v1",
    });
  });

  it.each([
    ["a carried-over finding", [{ auditResultId: "res-perf", severity: "HIGH", reviewedSeverity: null }]],
    ["no finding", []],
  ])("gives a domain whose audit did not finish no grade, with %s", async (_label, findings) => {
    const { tx, resultUpdates, getRunUpdate } = makeTx(
      [
        { id: "res-sec", grade: "A", gradeRefined: "A" },
        { id: "res-perf", grade: null, gradeRefined: "D", findingsCompleteAt: null },
      ],
      findings
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    expect(resultUpdates).toEqual([
      {
        id: "res-perf",
        data: {
          gradeRefined: null,
          scoreRefined: null,
          cleanupEffort: null,
          refinedSeverityCounts: Prisma.DbNull,
        },
      },
    ]);
    expect(getRunUpdate()).toEqual({
      overallGradeRefined: null,
      overallCleanupEffort: null,
      gradingModel: "ceiling_v1",
    });
  });

  it("clears scoreRefined to null on the per-domain update (B19)", async () => {
    const { tx, resultUpdates } = makeTx(
      [{ id: "res-sec", grade: "A", gradeRefined: "A" }],
      [{ auditResultId: "res-sec", severity: "HIGH", reviewedSeverity: null }]
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    const update = resultUpdates.find((u) => u.id === "res-sec")!;
    // ceiling_v1 is score-free: the stale numeric refined score is wiped (literal null, D1).
    expect(update.data.scoreRefined).toBeNull();
  });

  it("prefers reviewedSeverity over the raw severity", async () => {
    const { tx, resultUpdates } = makeTx(
      [{ id: "res-sec", grade: "A", gradeRefined: "A" }],
      [{ auditResultId: "res-sec", severity: "LOW", reviewedSeverity: "CRITICAL" }]
    );

    await rescoreAfterReconcile(tx as never, "run-N");

    const update = resultUpdates.find((u) => u.id === "res-sec")!;
    expect(update.data.gradeRefined).toBe("E");
    expect(update.data.cleanupEffort).toBe("S");
  });
});
