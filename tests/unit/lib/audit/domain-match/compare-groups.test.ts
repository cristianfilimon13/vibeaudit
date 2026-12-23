import { describe, expect, it } from "vitest";
import { buildDomainCompareGroups } from "@/lib/audit/domain-match/compare";
import type { DomainCompareFinding } from "@/lib/audit/domain-match/compare-types";

function finding(
  id: string,
  status: DomainCompareFinding["status"] = "OPEN",
  severity: DomainCompareFinding["severity"] = "LOW",
): DomainCompareFinding {
  return {
    id,
    title: id,
    description: "Finding description",
    severity,
    auditorSeverity: null,
    status,
    source: "LLM",
    category: null,
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    acceptedRiskId: null,
    acceptedRisk: null,
    markMovedFrom: null,
    createdAt: "2026-11-30T00:00:00.000Z",
  };
}

const pair = (olderFindingId: string, newerFindingId: string) => ({
  olderFindingId,
  newerFindingId,
  reason: "Same finding",
});

describe("buildDomainCompareGroups", () => {
  it("groups multiple old findings against one new row, using the worst old severity", () => {
    const oldLow = finding("low", "OPEN", "LOW");
    const oldCritical = finding("critical", "FIXED", "CRITICAL");
    const oldFalsePositive = finding("fp", "FALSE_POSITIVE", "HIGH");
    const newer = finding("still", "OPEN", "MEDIUM");
    const newOnly = finding("new");
    const result = buildDomainCompareGroups(
      [oldLow, oldCritical, oldFalsePositive],
      [newOnly, newer],
      [pair(oldLow.id, newer.id), pair(oldCritical.id, newer.id)],
    );

    expect(result).toEqual({
      fixed: [oldFalsePositive],
      stillThere: [{
        newer,
        older: [oldLow, oldCritical],
        severityChange: { from: "CRITICAL", to: "MEDIUM" },
        cameBack: true,
      }],
      new: [newOnly],
    });
  });

  it.each([
    ["RESOLVED", true],
    ["OPEN", false],
  ] as const)("uses %s to decide whether a finding came back", (status, cameBack) => {
    const older = finding("old", status);
    const newer = finding("new");
    expect(buildDomainCompareGroups([older], [newer], [pair(older.id, newer.id)]).stillThere)
      .toEqual([{ older: [older], newer, severityChange: null, cameBack }]);
  });

  it("uses the tier of each row and the new finding's tier on a matched row", () => {
    const fixed = [
      finding("fixed-resolved", "FIXED", "HIGH"),
      finding("fixed-fp", "FALSE_POSITIVE"),
      finding("fixed-accepted", "ACCEPTED_RISK"),
      finding("fixed-active"),
      finding("fixed-high", "OPEN", "HIGH"),
    ];
    const newOnly = [
      finding("new-resolved", "FIXED", "CRITICAL"),
      finding("new-fp", "FALSE_POSITIVE"),
      finding("new-accepted", "ACCEPTED_RISK"),
      finding("new-active"),
    ];
    const stillOld = [finding("old-active"), finding("old-accepted", "ACCEPTED_RISK")];
    const stillNew = [finding("still-accepted", "ACCEPTED_RISK"), finding("still-active")];
    const groups = buildDomainCompareGroups(
      [...fixed, ...stillOld],
      [...newOnly, ...stillNew],
      [pair(stillOld[0].id, stillNew[0].id), pair(stillOld[1].id, stillNew[1].id)],
    );

    expect(groups.fixed.map(({ id }) => id)).toEqual([
      "fixed-high", "fixed-active", "fixed-accepted", "fixed-fp", "fixed-resolved",
    ]);
    expect(groups.stillThere.map(({ newer }) => newer.id)).toEqual(["still-active", "still-accepted"]);
    expect(groups.new.map(({ id }) => id)).toEqual([
      "new-active", "new-accepted", "new-fp", "new-resolved",
    ]);
  });
});
