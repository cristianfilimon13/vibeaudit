import { describe, expect, it } from "vitest";
import { buildDomainFindingLabels } from "@/lib/audit/domain-match/labels";
import type { DomainMatchPair } from "@/lib/audit/domain-match/types";

// The live result first, then the results it replaced, newest first.
const LIVE = { id: "live", createdAt: new Date("2026-12-01T12:00:00Z") };
const PREVIOUS = { id: "previous", createdAt: new Date("2026-11-29T12:00:00Z") };
const FIRST = { id: "first", createdAt: new Date("2026-11-24T12:00:00Z") };

function pair(olderFindingId: string, newerFindingId: string): DomainMatchPair {
  return { olderFindingId, newerFindingId, reason: "same issue" };
}

describe("buildDomainFindingLabels", () => {
  it("labels nothing on a domain with no earlier result", () => {
    expect(
      buildDomainFindingLabels({ results: [LIVE], links: [], liveFindingIds: ["f1"], truncated: false })
    ).toEqual({});
  });

  it("labels nothing when the match with the replaced result cannot be read", () => {
    expect(
      buildDomainFindingLabels({
        results: [LIVE, PREVIOUS],
        links: [null],
        liveFindingIds: ["f1"],
        truncated: false,
      })
    ).toEqual({});
  });

  it("labels a finding with no pair as new and a paired one as still there", () => {
    const labels = buildDomainFindingLabels({
      results: [LIVE, PREVIOUS],
      links: [[pair("p1", "f1")]],
      liveFindingIds: ["f1", "f2"],
      truncated: false,
    });

    expect(labels).toEqual({
      f1: { kind: "STILL_THERE", since: PREVIOUS.createdAt.toISOString(), orEarlier: false },
      f2: { kind: "NEW" },
    });
  });

  it("dates a finding by the oldest result in the chain that had it", () => {
    const labels = buildDomainFindingLabels({
      results: [LIVE, PREVIOUS, FIRST],
      links: [[pair("p1", "f1"), pair("p2", "f2")], [pair("a1", "p1")]],
      liveFindingIds: ["f1", "f2"],
      truncated: false,
    });

    expect(labels).toEqual({
      f1: { kind: "STILL_THERE", since: FIRST.createdAt.toISOString(), orEarlier: false },
      f2: { kind: "STILL_THERE", since: PREVIOUS.createdAt.toISOString(), orEarlier: false },
    });
  });

  it("follows every older finding a live finding merged", () => {
    const labels = buildDomainFindingLabels({
      results: [LIVE, PREVIOUS, FIRST],
      links: [[pair("p1", "f1"), pair("p2", "f1")], [pair("a2", "p2")]],
      liveFindingIds: ["f1"],
      truncated: false,
    });

    expect(labels.f1).toEqual({
      kind: "STILL_THERE",
      since: FIRST.createdAt.toISOString(),
      orEarlier: false,
    });
  });

  it("says or earlier when a later match in the chain cannot be read", () => {
    const labels = buildDomainFindingLabels({
      results: [LIVE, PREVIOUS, FIRST],
      links: [[pair("p1", "f1")], null],
      liveFindingIds: ["f1"],
      truncated: false,
    });

    expect(labels.f1).toEqual({
      kind: "STILL_THERE",
      since: PREVIOUS.createdAt.toISOString(),
      orEarlier: true,
    });
  });

  it("says or earlier when the chain reaches the end of a cut history", () => {
    const labels = buildDomainFindingLabels({
      results: [LIVE, PREVIOUS],
      links: [[pair("p1", "f1")]],
      liveFindingIds: ["f1"],
      truncated: true,
    });

    expect(labels.f1).toEqual({
      kind: "STILL_THERE",
      since: PREVIOUS.createdAt.toISOString(),
      orEarlier: true,
    });
  });
});
