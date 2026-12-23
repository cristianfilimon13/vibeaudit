import { describe, it, expect } from "vitest";
import { calculateOverallGrade } from "@/lib/audit/grade-calculator";

describe("calculateOverallGrade", () => {
  // --- backward compat: old single-letter grades ---
  it("returns A for all A grades", () => {
    expect(calculateOverallGrade(["A", "A", "A"])).toBe("A");
  });

  it("returns E for all F grades (F maps to E=40)", () => {
    expect(calculateOverallGrade(["F", "F", "F"])).toBe("E");
  });

  it("returns null for empty array", () => {
    expect(calculateOverallGrade([])).toBeNull();
  });

  it("returns null for all null grades", () => {
    expect(calculateOverallGrade([null, null, null])).toBeNull();
  });

  it("ignores null grades in average", () => {
    expect(calculateOverallGrade(["A", null, "A"])).toBe("A");
  });

  it("calculates B for mix of A and C", () => {
    // A=95, C=75, avg=85 → B
    expect(calculateOverallGrade(["A", "C"])).toBe("B");
  });

  it("calculates C for mix of B and D", () => {
    // B=85, D=65, avg=75 → C
    expect(calculateOverallGrade(["B", "D"])).toBe("C");
  });

  it("handles single grade", () => {
    expect(calculateOverallGrade(["B"])).toBe("B");
  });

  it("handles all 13 domains with mixed grades", () => {
    const grades = ["A", "A", "B", "B", "B", "C", "C", "C", "B", "A", "B", "C", "D"];
    const result = calculateOverallGrade(grades);
    expect(result).not.toBeNull();
  });

  it("ignores unknown grade values", () => {
    // A=95, B=85, avg=90 → A-
    const result = calculateOverallGrade(["A", "X" as string, "B"]);
    expect(result).toBe("A-");
  });

  // --- new extended scale ---
  it("returns A++ for all A++ grades", () => {
    expect(calculateOverallGrade(["A++", "A++"])).toBe("A++");
  });

  it("returns A+ for A+ grades", () => {
    expect(calculateOverallGrade(["A+", "A+"])).toBe("A+");
  });

  it("returns A- for A- grades", () => {
    expect(calculateOverallGrade(["A-", "A-"])).toBe("A-");
  });

  it("returns B+ for B+ grades", () => {
    expect(calculateOverallGrade(["B+", "B+"])).toBe("B+");
  });

  it("returns B- for B- grades", () => {
    expect(calculateOverallGrade(["B-", "B-"])).toBe("B-");
  });

  it("returns C+ for C+ grades", () => {
    expect(calculateOverallGrade(["C+", "C+"])).toBe("C+");
  });

  it("returns D- for D- grades", () => {
    expect(calculateOverallGrade(["D-", "D-"])).toBe("D-");
  });

  it("returns E for E grades", () => {
    expect(calculateOverallGrade(["E", "E"])).toBe("E");
  });

  it("mixes old and new scale grades", () => {
    // A=95, A+=98, avg=96.5 → A (threshold for A+ is 97)
    const result = calculateOverallGrade(["A", "A+"]);
    expect(result).toBe("A");
  });

  it("mixes A+ with B+ correctly", () => {
    // A+=98, B+=88, avg=93 → A
    const result = calculateOverallGrade(["A+", "B+"]);
    expect(result).toBe("A");
  });
});
