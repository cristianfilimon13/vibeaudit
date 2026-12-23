import { describe, expect, it } from "vitest";

import {
  deriveLiveGrade,
  deriveLiveGradeFromCounts,
  isGradeBearing,
  isGradeImproved,
  type LiveGrade,
  type LiveGradeFinding,
  type LiveGradeResult,
} from "@/lib/findings/live-grade";
import { aggregateCounts, type SeverityCount } from "@/lib/findings/grade";

const COMPLETE = { complete: true };
const PARTIAL = { complete: false };

function evaluated(...ids: string[]): LiveGradeResult[] {
  return ids.map((auditResultId) => ({ auditResultId, evaluated: true }));
}

function finding(overrides: Partial<LiveGradeFinding>): LiveGradeFinding {
  return {
    auditResultId: "r1",
    severity: "LOW",
    status: "OPEN",
    visibleInReport: true,
    ...overrides,
  };
}

describe("isGradeBearing", () => {
  it("is true for visible OPEN and RESOLVED findings", () => {
    expect(isGradeBearing({ status: "OPEN", visibleInReport: true })).toBe(true);
    expect(isGradeBearing({ status: "RESOLVED", visibleInReport: true })).toBe(true);
    expect(isGradeBearing({ status: "open" })).toBe(true);
  });

  it("is false for FIXED, ACCEPTED_RISK and FALSE_POSITIVE", () => {
    expect(isGradeBearing({ status: "FIXED", visibleInReport: true })).toBe(false);
    expect(isGradeBearing({ status: "ACCEPTED_RISK", visibleInReport: true })).toBe(false);
    expect(isGradeBearing({ status: "FALSE_POSITIVE", visibleInReport: true })).toBe(false);
  });

  it("is false for anything hidden from the report", () => {
    expect(isGradeBearing({ status: "OPEN", visibleInReport: false })).toBe(false);
  });
});

describe("deriveLiveGrade", () => {
  const results = evaluated("r1");

  it("is lumpy at the ceiling: fixing every LOW under a CRITICAL stays E", () => {
    const initial = deriveLiveGrade(results, [
      finding({ severity: "CRITICAL", status: "OPEN" }),
      ...Array.from({ length: 20 }, () => finding({ severity: "LOW", status: "OPEN" })),
    ], COMPLETE);
    expect(initial.overall.grade).toBe("E");

    // All 20 LOW verified fixed, CRITICAL still open → still E (ceiling model).
    const lowsFixed = deriveLiveGrade(results, [
      finding({ severity: "CRITICAL", status: "OPEN" }),
      ...Array.from({ length: 20 }, () => finding({ severity: "LOW", status: "FIXED" })),
    ], COMPLETE);
    expect(lowsFixed.overall.grade).toBe("E");

    // CRITICAL fixed too → empty active set → A, all clear.
    const allFixed = deriveLiveGrade(results, [
      finding({ severity: "CRITICAL", status: "FIXED" }),
      ...Array.from({ length: 20 }, () => finding({ severity: "LOW", status: "FIXED" })),
    ], COMPLETE);
    expect(allFixed.overall.grade).toBe("A");
    expect(allFixed.allClear).toBe(true);
  });

  it("keeps RESOLVED findings in the grade (not all-clear until verified)", () => {
    const result = deriveLiveGrade(results, [
      finding({ severity: "CRITICAL", status: "FIXED" }),
      finding({ severity: "LOW", status: "RESOLVED" }),
    ], COMPLETE);
    // The LOW is still grade-bearing → grade B, not A.
    expect(result.overall.grade).toBe("B");
    expect(result.allClear).toBe(false);
  });

  it("scores each domain from its live letter and averages for overall", () => {
    const multi = deriveLiveGrade(
      evaluated("r1", "r2"),
      [
        finding({ auditResultId: "r1", severity: "MEDIUM", status: "OPEN" }), // C → 75
        finding({ auditResultId: "r2", severity: "CRITICAL", status: "OPEN" }), // E → 40
      ],
      COMPLETE
    );
    expect(multi.domains.r1.grade).toBe("C");
    expect(multi.domains.r1.score).toBe(75);
    expect(multi.domains.r2.grade).toBe("E");
    expect(multi.domains.r2.score).toBe(40);
    expect(multi.overall.grade).toBe("E"); // worst domain
    expect(multi.overall.score).toBe(Math.round((75 + 40) / 2));
  });

  it("returns a clean A / all-clear for zero active findings", () => {
    const empty = deriveLiveGrade(results, [], COMPLETE);
    expect(empty.overall.grade).toBe("A");
    expect(empty.domains.r1.grade).toBe("A");
    expect(empty.domains.r1.cleanupEffort).toBe("XS");
    expect(empty.allClear).toBe(true);
  });

  it("has no overall grade, score or effort for a run without results", () => {
    for (const coverage of [PARTIAL, COMPLETE]) {
      const empty = deriveLiveGrade([], [], coverage);
      expect(empty.overall.grade).toBeNull();
      expect(empty.overall.score).toBeNull();
      expect(empty.overall.cleanupEffort).toBeNull();
      expect(empty.allClear).toBe(false);
    }
  });

  it("excludes hidden findings from the live grade", () => {
    const hidden = deriveLiveGrade(results, [
      finding({ severity: "CRITICAL", status: "OPEN", visibleInReport: false }),
    ], COMPLETE);
    expect(hidden.overall.grade).toBe("A");
    expect(hidden.allClear).toBe(true);
  });
});

describe("deriveLiveGradeFromCounts", () => {
  it("gives the same bundle as deriveLiveGrade on the same findings", () => {
    const results = evaluated("r1", "r2", "r3");
    const findings = [
      finding({ auditResultId: "r1", severity: "HIGH" }),
      finding({ auditResultId: "r1", severity: "HIGH", reviewedSeverity: "MEDIUM" }),
      finding({ auditResultId: "r2", severity: "LOW", status: "RESOLVED" }),
      finding({ auditResultId: "r2", severity: "INFO" }),
    ];

    const fromCounts = deriveLiveGradeFromCounts(results, {
      r1: { CRITICAL: 0, HIGH: 1, MEDIUM: 1, LOW: 0, INFO: 0 },
      r2: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1, INFO: 1 },
    }, COMPLETE);

    expect(fromCounts).toEqual(deriveLiveGrade(results, findings, COMPLETE));
    expect(fromCounts.domains.r3.grade).toBe("A");
  });

  it("ignores counts of results outside the run", () => {
    const live = deriveLiveGradeFromCounts(evaluated("r1"), {
      r1: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1, INFO: 0 },
      other: { CRITICAL: 3, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
    }, COMPLETE);

    expect(live.overall.counts).toEqual({ CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1, INFO: 0 });
    expect(live.overall.grade).toBe("B");
  });
});

// Both ways to the live grade must follow the same rule: from finding rows, and
// from counts already reduced to the grade-bearing set.
function countsOf(findings: LiveGradeFinding[]): Record<string, SeverityCount> {
  const byResult: Record<string, SeverityCount> = {};
  for (const id of new Set(findings.map((row) => row.auditResultId))) {
    const bearing = findings.filter((row) => row.auditResultId === id && isGradeBearing(row));
    if (bearing.length > 0) byResult[id] = aggregateCounts(bearing);
  }
  return byResult;
}

const paths: [
  string,
  (results: LiveGradeResult[], findings: LiveGradeFinding[], coverage: { complete: boolean }) => LiveGrade,
][] = [
  ["deriveLiveGrade", deriveLiveGrade],
  [
    "deriveLiveGradeFromCounts",
    (results, findings, coverage) => deriveLiveGradeFromCounts(results, countsOf(findings), coverage),
  ],
];

describe.each(paths)("%s — results without a finished audit", (_name, derive) => {
  const failed: LiveGradeResult = { auditResultId: "r1", evaluated: false };

  it.each<[string, LiveGradeFinding[], Partial<SeverityCount>]>([
    ["no findings", [], {}],
    [
      "only hidden findings",
      [finding({ severity: "CRITICAL", visibleInReport: false })],
      {},
    ],
    ["only static findings", [finding({ severity: "HIGH" }), finding({ severity: "LOW" })], { HIGH: 1, LOW: 1 }],
    ["only a verified static finding", [finding({ severity: "HIGH", status: "FIXED" })], {}],
  ])("gives no grade to an unevaluated result with %s", (_case, findings, counts) => {
    const live = derive([failed], findings, PARTIAL);
    const expectedCounts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0, ...counts };

    expect(live.domains.r1).toEqual({
      grade: null,
      score: null,
      cleanupEffort: null,
      counts: expectedCounts,
    });
    expect(live.overall).toEqual({
      grade: null,
      score: null,
      cleanupEffort: null,
      counts: expectedCounts,
    });
    expect(live.allClear).toBe(false);
  });

  it("keeps the grade of the evaluated domains when another one failed", () => {
    const live = derive(
      [failed, ...evaluated("r2")],
      [finding({ severity: "HIGH" }), finding({ auditResultId: "r2", severity: "MEDIUM" })],
      PARTIAL
    );

    expect(live.domains.r1.grade).toBeNull();
    expect(live.domains.r2.grade).toBe("C");
    expect(live.domains.r2.score).toBe(75);
    expect(live.overall.grade).toBeNull();
    expect(live.overall.counts).toEqual({ CRITICAL: 0, HIGH: 1, MEDIUM: 1, LOW: 0, INFO: 0 });
  });

  it("has no overall grade when a domain of the run has no result", () => {
    // Two clean domains, and a third that the run expected and never got.
    const live = derive(evaluated("r1", "r2"), [], PARTIAL);

    expect(live.domains.r1.grade).toBe("A");
    expect(live.domains.r2.grade).toBe("A");
    expect(live.overall.grade).toBeNull();
    expect(live.overall.score).toBeNull();
    expect(live.overall.cleanupEffort).toBeNull();
    expect(live.allClear).toBe(false);
  });

  it("never averages an unevaluated result, even when the caller says complete", () => {
    const live = derive([failed, ...evaluated("r2")], [], COMPLETE);

    expect(live.overall.grade).toBeNull();
    expect(live.overall.score).toBeNull();
    expect(live.allClear).toBe(false);
  });

  it("counts only the findings of the given results", () => {
    const live = derive(
      evaluated("r1"),
      [finding({ severity: "LOW" }), finding({ auditResultId: "replaced", severity: "CRITICAL" })],
      COMPLETE
    );

    expect(live.overall.counts).toEqual({ CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1, INFO: 0 });
    expect(live.overall.grade).toBe("B");
    expect(live.allClear).toBe(false);
  });

  it("control: a finished audit with no findings is a clean A", () => {
    const live = derive(evaluated("r1"), [], COMPLETE);

    expect(live.overall).toMatchObject({ grade: "A", score: 95, cleanupEffort: "XS" });
    expect(live.allClear).toBe(true);
  });
});

describe("isGradeImproved (run-page baseline hint)", () => {
  it("is true only when the live letter ranks strictly better than the baseline", () => {
    expect(isGradeImproved("A", "E")).toBe(true); // verified all the way down
    expect(isGradeImproved("B", "D")).toBe(true);
    expect(isGradeImproved("D", "E")).toBe(true); // one notch is enough
  });

  it("is false when the grade is unchanged (no hint on a flat run)", () => {
    expect(isGradeImproved("C", "C")).toBe(false);
    expect(isGradeImproved("A", "A")).toBe(false);
  });

  it("is false when the live grade is worse than the baseline", () => {
    // Can't happen on a finished run, but the predicate must never claim progress.
    expect(isGradeImproved("E", "A")).toBe(false);
    expect(isGradeImproved("D", "B")).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(isGradeImproved("a", "e")).toBe(true);
    expect(isGradeImproved("c", "C")).toBe(false);
  });

  it("is false when either grade is missing", () => {
    expect(isGradeImproved(null, "E")).toBe(false);
    expect(isGradeImproved("A", null)).toBe(false);
    expect(isGradeImproved(undefined, undefined)).toBe(false);
    expect(isGradeImproved("A", "")).toBe(false);
  });

  it("is false for a run whose live grade is null because it is partial", () => {
    const live = deriveLiveGrade([{ auditResultId: "r1", evaluated: false }], [], PARTIAL);
    expect(isGradeImproved(live.overall.grade, "E")).toBe(false);
    expect(isGradeImproved(live.domains.r1.grade, "E")).toBe(false);
  });

  it("is false for unrecognized letters (e.g. legacy F) rather than guessing", () => {
    expect(isGradeImproved("F", "E")).toBe(false);
    expect(isGradeImproved("A", "Z")).toBe(false);
  });
});
