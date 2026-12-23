import { describe, expect, it } from "vitest";

import { noVisibleFindingsFloorRule } from "@/lib/audit/refinement/rules/scoring/no-visible-findings-floor";
import { recalculateDomainRule } from "@/lib/audit/refinement/rules/scoring/recalculate-domain";
import { recalculateOverallRule } from "@/lib/audit/refinement/rules/scoring/recalculate-overall";
import { buildContext, buildFinding, buildResult } from "../test-helpers";

describe("scoring refinement rules", () => {
  it("recalculates domain ceiling grade, effort, and counts from visible findings", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({ severity: "HIGH" }),
        buildFinding({
          id: "finding-2",
          severity: "MEDIUM",
          reviewedSeverity: "LOW",
        }),
      ],
    });

    await recalculateDomainRule.run(ctx);

    expect(ctx.results[0]?.refinedSeverityCounts).toEqual({
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 0,
      LOW: 1,
      INFO: 0,
    });
    expect(ctx.results[0]?.scoreRefined).toBeNull();
    expect(ctx.results[0]?.gradeRefined).toBe("D");
    expect(ctx.results[0]?.cleanupEffort).toBe("S");
  });

  it("uses the worst present severity instead of the old penalty matrix", async () => {
    const ctx = buildContext({
      findings: Array.from({ length: 80 }, (_, index) =>
        buildFinding({ id: `finding-${index + 1}`, severity: "MEDIUM" })
      ),
      results: [buildResult({ gradeRefined: "A", scoreRefined: 95 })],
    });

    await recalculateDomainRule.run(ctx);

    expect(ctx.results[0]?.gradeRefined).toBe("C");
    expect(ctx.results[0]?.cleanupEffort).toBe("XL");
  });

  it.each([
    ["a static finding", [buildFinding({ severity: "HIGH" })]],
    ["a hidden finding", [buildFinding({ visibleInReport: false })]],
    ["no finding", []],
  ])("gives a failed domain with %s no grade", async (_label, findings) => {
    const ctx = buildContext({
      findings,
      results: [
        buildResult({
          domainFailed: true,
          grade: null,
          gradeRefined: "D",
          scoreRefined: 60,
          cleanupEffort: "S",
          refinedSeverityCounts: { HIGH: 1 },
        }),
      ],
    });

    await recalculateDomainRule.run(ctx);
    await noVisibleFindingsFloorRule.run(ctx);

    expect(ctx.results[0]).toMatchObject({
      gradeRefined: null,
      scoreRefined: null,
      cleanupEffort: null,
      refinedSeverityCounts: null,
    });
  });

  it("does not flag a failed domain whose findings are all hidden, with a stale grade", async () => {
    const ctx = buildContext({
      findings: [buildFinding({ visibleInReport: false })],
      results: [buildResult({ domainFailed: true, grade: null, gradeRefined: "D" })],
    });

    const outcome = await noVisibleFindingsFloorRule.run(ctx);

    expect(outcome.findingsTouched).toBe(0);
    expect(ctx.results[0]?.refinedSeverityCounts).toBeNull();
  });

  it("flags results whose findings are all hidden", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({ visibleInReport: false }),
        buildFinding({
          id: "finding-2",
          auditResultId: "result-1",
          visibleInReport: false,
        }),
      ],
    });

    await noVisibleFindingsFloorRule.run(ctx);

    expect(ctx.results[0]?.refinedSeverityCounts).toEqual({
      flagged: true,
      hidden: 2,
    });
  });

  it("stores the refined overall grade in telemetry summary", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({ severity: "CRITICAL" }),
        buildFinding({
          id: "finding-2",
          auditResultId: "result-2",
          severity: "LOW",
        }),
      ],
      results: [
        buildResult({ auditResultId: "result-1", gradeRefined: "E" }),
        buildResult({
          auditResultId: "result-2",
          domain: "PERFORMANCE",
          grade: "C",
          gradeRefined: "B",
        }),
      ],
    });

    await recalculateOverallRule.run(ctx);

    expect(ctx.telemetry.summary).toEqual({
      overallGradeRefined: "E",
      overallCleanupEffort: "S",
      gradingModel: "ceiling_v1",
    });
  });
});
