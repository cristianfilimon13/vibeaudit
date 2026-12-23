import { describe, expect, it } from "vitest";
import {
  activeCountsFromFindings,
  aggregateSeverityCounts,
  countsFromFindings,
  emptySeverityCounts,
} from "@/lib/redesign/aggregate-severity";

describe("emptySeverityCounts", () => {
  it("returns zero buckets for all five severities", () => {
    expect(emptySeverityCounts()).toEqual({
      info: 0,
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
    });
  });

  it("returns a fresh object each call (no shared mutation)", () => {
    const a = emptySeverityCounts();
    a.info = 99;
    expect(emptySeverityCounts().info).toBe(0);
  });
});

describe("aggregateSeverityCounts", () => {
  it("sums lower and upper case keys across items", () => {
    const total = aggregateSeverityCounts([
      { info: 1, HIGH: 2 },
      { high: 1, critical: 3 },
      null,
      undefined,
    ]);
    expect(total).toEqual({ info: 1, low: 0, medium: 0, high: 3, critical: 3 });
  });

  it("handles empty input", () => {
    expect(aggregateSeverityCounts([])).toEqual(emptySeverityCounts());
  });
});

describe("countsFromFindings", () => {
  it("normalizes severity case and counts each finding", () => {
    const counts = countsFromFindings([
      { severity: "HIGH" },
      { severity: "high" },
      { severity: "Medium" },
      { severity: "unknown" }, // → info
    ]);
    expect(counts).toEqual({ info: 1, low: 0, medium: 1, high: 2, critical: 0 });
  });

  it("returns zeroed counts for empty list", () => {
    expect(countsFromFindings([])).toEqual(emptySeverityCounts());
  });
});

describe("activeCountsFromFindings", () => {
  it("counts only active-tier findings (excludes FIXED / ACCEPTED_RISK / carried-over RESOLVED)", () => {
    const counts = activeCountsFromFindings([
      { severity: "CRITICAL", status: "OPEN" },
      { severity: "CRITICAL", status: "FIXED" }, // resolved tier → excluded
      { severity: "HIGH", status: "ACCEPTED_RISK" }, // accepted tier → excluded
      { severity: "HIGH", status: "RESOLVED", lineageStatus: "RESOLVED" }, // resolved tier → excluded
      { severity: "MEDIUM", status: "RESOLVED" }, // still active tier → counted
    ]);
    expect(counts).toEqual({ info: 0, low: 0, medium: 1, high: 0, critical: 1 });
  });

  it("falls back to active when status/lineageStatus are absent", () => {
    const counts = activeCountsFromFindings([{ severity: "LOW" }]);
    expect(counts).toEqual({ info: 0, low: 1, medium: 0, high: 0, critical: 0 });
  });

  it("returns zeroed counts for empty list", () => {
    expect(activeCountsFromFindings([])).toEqual(emptySeverityCounts());
  });
});
