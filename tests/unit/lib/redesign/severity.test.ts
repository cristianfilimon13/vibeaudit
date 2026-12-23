import { describe, expect, it } from "vitest";
import {
  compareDomainsWorstFirst,
  gradeRank,
  gradeToScore,
  normalizeSeverity,
  scoreToGrade,
  severityCells,
  severityCellsNoInfo,
  severityCount,
  infoCount,
} from "@/lib/redesign/severity";

describe("scoreToGrade", () => {
  it("maps score edges to grades", () => {
    expect(scoreToGrade(0)).toBe("F");
    expect(scoreToGrade(59)).toBe("F");
    expect(scoreToGrade(60)).toBe("D");
    expect(scoreToGrade(69)).toBe("D");
    expect(scoreToGrade(70)).toBe("C");
    expect(scoreToGrade(79)).toBe("C");
    expect(scoreToGrade(80)).toBe("B");
    expect(scoreToGrade(89)).toBe("B");
    expect(scoreToGrade(90)).toBe("A");
    expect(scoreToGrade(100)).toBe("A");
  });
});

describe("gradeToScore", () => {
  it("maps each letter to its midpoint", () => {
    expect(gradeToScore("A")).toBe(95);
    expect(gradeToScore("B+")).toBe(85);
    expect(gradeToScore("c")).toBe(75);
    expect(gradeToScore("D")).toBe(65);
    expect(gradeToScore("F")).toBe(40);
  });

  it("returns F-tier score for null/undefined/unknown", () => {
    expect(gradeToScore(null)).toBe(40);
    expect(gradeToScore(undefined)).toBe(40);
    expect(gradeToScore("Z")).toBe(40);
    expect(gradeToScore("")).toBe(40);
  });
});

describe("gradeRank", () => {
  it("ranks F lowest and A highest", () => {
    expect(gradeRank("F")).toBe(0);
    expect(gradeRank("D")).toBe(1);
    expect(gradeRank("C")).toBe(2);
    expect(gradeRank("B")).toBe(3);
    expect(gradeRank("A")).toBe(4);
    expect(gradeRank(null)).toBe(0);
  });
});

describe("normalizeSeverity", () => {
  it("lowercases known severities", () => {
    expect(normalizeSeverity("HIGH")).toBe("high");
    expect(normalizeSeverity("Medium")).toBe("medium");
    expect(normalizeSeverity("critical")).toBe("critical");
  });

  it("falls back to info for unknown values", () => {
    expect(normalizeSeverity("urgent")).toBe("info");
    expect(normalizeSeverity("")).toBe("info");
  });
});

describe("severityCount", () => {
  it("reads both lower and upper case keys", () => {
    expect(severityCount({ HIGH: 4 }, "high")).toBe(4);
    expect(severityCount({ low: 2 }, "low")).toBe(2);
  });

  it("returns 0 for missing or negative inputs", () => {
    expect(severityCount(undefined, "info")).toBe(0);
    expect(severityCount({}, "info")).toBe(0);
    expect(severityCount({ critical: -3 }, "critical")).toBe(0);
  });
});

describe("severityCells", () => {
  it("returns five cells in canonical order", () => {
    const cells = severityCells({});
    expect(cells.map((c) => c.severity)).toEqual([
      "critical",
      "high",
      "medium",
      "low",
      "info",
    ]);
    expect(cells.every((c) => c.percentage === 0)).toBe(true);
  });

  it("computes proportional percentages", () => {
    const cells = severityCells({ INFO: 1, low: 1, critical: 2 });
    expect(cells).toHaveLength(5);
    expect(cells.find((c) => c.severity === "critical")?.percentage).toBe(50);
    expect(cells.find((c) => c.severity === "info")?.percentage).toBe(25);
    expect(cells.find((c) => c.severity === "medium")?.count).toBe(0);
  });

  it("uses uppercase key when lowercase is missing", () => {
    const cells = severityCells({ HIGH: 2 });
    expect(cells.find((c) => c.severity === "high")?.count).toBe(2);
  });
});

describe("severityCellsNoInfo", () => {
  it("returns four cells in canonical order without info", () => {
    const cells = severityCellsNoInfo({});
    expect(cells.map((c) => c.severity)).toEqual([
      "critical",
      "high",
      "medium",
      "low",
    ]);
  });

  it("computes percentages only from the four visible severities", () => {
    const cells = severityCellsNoInfo({ INFO: 10, LOW: 1, CRITICAL: 3 });
    expect(cells.find((c) => c.severity === "critical")?.percentage).toBe(75);
    expect(cells.find((c) => c.severity === "low")?.percentage).toBe(25);
  });
});

describe("infoCount", () => {
  it("reads the info bucket without affecting bar math", () => {
    expect(infoCount({ INFO: 3 })).toBe(3);
    expect(infoCount({ info: 2 })).toBe(2);
    expect(infoCount(undefined)).toBe(0);
  });
});

describe("compareDomainsWorstFirst", () => {
  it("orders by score asc, then findingCount desc, then label", () => {
    const sorted = [
      { label: "Beta", grade: "C", findingCount: 1 },
      { label: "Alpha", grade: "C", findingCount: 1 },
      { label: "Critical", grade: "F", findingCount: 0 },
      { label: "Noisy", grade: "C", findingCount: 3 },
    ].sort(compareDomainsWorstFirst);

    expect(sorted.map((d) => d.label)).toEqual([
      "Critical",
      "Noisy",
      "Alpha",
      "Beta",
    ]);
  });

  it("prefers explicit score over grade-derived score", () => {
    const sorted = [
      { label: "X", grade: "A", score: 10 },
      { label: "Y", grade: "F" },
    ].sort(compareDomainsWorstFirst);
    expect(sorted[0].label).toBe("X");
  });

  it("falls back to count field when findingCount is missing", () => {
    const sorted = [
      { label: "A", grade: "C", count: 1 },
      { label: "B", grade: "C", count: 5 },
    ].sort(compareDomainsWorstFirst);
    expect(sorted.map((d) => d.label)).toEqual(["B", "A"]);
  });
});
