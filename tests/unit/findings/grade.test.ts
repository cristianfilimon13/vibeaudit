import { describe, expect, it } from "vitest";

import {
  aggregateCounts,
  ceilingGrade,
  cleanupEffort,
  DOMAIN_EFFORT_MAX,
  emptySeverityCount,
  OVERALL_EFFORT_MAX,
  weightedPoints,
  worstGrade,
  type SeverityCount,
} from "@/lib/findings/grade";

function counts(overrides: Partial<SeverityCount> = {}): SeverityCount {
  return {
    ...emptySeverityCount(),
    ...overrides,
  };
}

describe("ceilingGrade", () => {
  it("maps the worst present severity to a flat A-E grade", () => {
    expect(ceilingGrade(counts({ CRITICAL: 1 }))).toBe("E");
    expect(ceilingGrade(counts({ HIGH: 1 }))).toBe("D");
    expect(ceilingGrade(counts({ MEDIUM: 1 }))).toBe("C");
    expect(ceilingGrade(counts({ LOW: 1 }))).toBe("B");
  });

  it("returns A for empty and info-only counts", () => {
    expect(ceilingGrade(counts())).toBe("A");
    expect(ceilingGrade(counts({ INFO: 4 }))).toBe("A");
  });
});

describe("worstGrade", () => {
  it("returns the worst letter grade across the list", () => {
    expect(worstGrade(["A", "C", "E"])).toBe("E");
    expect(worstGrade([null, "B"])).toBe("B");
    expect(worstGrade(["A++", "B-", "F"])).toBe("E");
  });

  it("returns null for empty or all-null inputs", () => {
    expect(worstGrade([])).toBeNull();
    expect(worstGrade([null, null])).toBeNull();
  });
});

describe("weightedPoints", () => {
  it("applies severity weights with diminishing returns after three findings", () => {
    expect(weightedPoints(counts({ MEDIUM: 10 }))).toBe(13);
    expect(weightedPoints(counts({ INFO: 50 }))).toBe(0);
  });
});

describe("cleanupEffort", () => {
  it("uses the domain ladder thresholds", () => {
    expect(DOMAIN_EFFORT_MAX).toEqual({ XS: 2, S: 8, M: 20, L: 45 });
    expect(cleanupEffort(counts(), "domain")).toBe("XS");
    expect(cleanupEffort(counts({ CRITICAL: 1 }), "domain")).toBe("S");
    expect(cleanupEffort(counts({ MEDIUM: 10 }), "domain")).toBe("M");
    expect(cleanupEffort(counts({ MEDIUM: 100 }), "domain")).toBe("XL");
  });

  it("uses the overall ladder thresholds", () => {
    expect(OVERALL_EFFORT_MAX).toEqual({ XS: 6, S: 25, M: 70, L: 160 });
    expect(cleanupEffort(counts({ HIGH: 1 }), "overall")).toBe("XS");
    expect(cleanupEffort(counts({ HIGH: 5 }), "overall")).toBe("S");
  });
});

describe("aggregateCounts", () => {
  it("counts only visible findings and prefers reviewedSeverity", () => {
    expect(
      aggregateCounts([
        { severity: "high", visibleInReport: true },
        { severity: "medium", reviewedSeverity: "LOW", visibleInReport: true },
        { severity: "critical", visibleInReport: false },
        { severity: "unknown" },
      ])
    ).toEqual({
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 0,
      LOW: 1,
      INFO: 1,
    });
  });
});
