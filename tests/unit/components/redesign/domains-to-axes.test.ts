import { describe, expect, it } from "vitest";
import { domainsToAxes, type DomainScore } from "@/app/(dashboard)/projects/[projectSlug]/page";

// The radar's axes track the run's real domain set instead of a fixed
// `slice(0, 16)`: a run on fewer active domains gets fewer axes, and nothing
// past 16 is dropped silently.

function makeDomains(count: number): DomainScore[] {
  return Array.from({ length: count }).map((_, index) => ({
    domain: `DOMAIN_${index}`,
    score: 70 + index,
    grade: "B",
    findingsCount: index,
    severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
  }));
}

describe("domainsToAxes", () => {
  it("returns exactly 16 axes for a run on the 16 domains", () => {
    expect(domainsToAxes(makeDomains(16))).toHaveLength(16);
  });

  it("returns one axis per domain when the run covered fewer domains", () => {
    expect(domainsToAxes(makeDomains(14))).toHaveLength(14);
  });

  it("does not truncate an input larger than 16", () => {
    expect(domainsToAxes(makeDomains(20))).toHaveLength(20);
  });

  it("falls back to a grade-derived score when score is null", () => {
    const axes = domainsToAxes([
      { domain: "SECURITY", score: null, grade: "A", findingsCount: 0, severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 } },
    ]);
    expect(axes[0].score).toBeGreaterThan(0);
  });
});
