import { describe, expect, it } from "vitest";
import { parseDomainMatchResponse, parseStoredDomainMatchPairs } from "@/lib/audit/domain-match/parse";

const aliases = { older: { O1: "first", O2: "second" }, newer: { N1: "third" } };
const match = { old: "O1", new: "N1", reason: "Same form field" };
const stored = { olderFindingId: "first", newerFindingId: "third", reason: "Same form field" };

describe("parseDomainMatchResponse", () => {
  it("reads fenced JSON and translates several older findings matched to one newer finding", () => {
    const json = JSON.stringify({ pairs: [match, { ...match, old: "O2" }] });
    expect(parseDomainMatchResponse(`\`\`\`json\n${json}\n\`\`\``, aliases)).toEqual({
      ok: true,
      pairs: [stored, { ...stored, olderFindingId: "second" }],
    });
  });

  it.each([
    [match, { ...match, old: "O2", new: "N2" }],
    [match, { ...match, old: "O3" }],
    [match, { ...match, old: "toString" }],
    [match, match],
  ].map((pairs) => ({ pairs })))("rejects the entire response for invalid or reused aliases (%j)", (value) => {
    expect(parseDomainMatchResponse(JSON.stringify(value), aliases)).toMatchObject({
      ok: false,
      error: expect.any(String),
    });
  });

  it("rejects malformed JSON and a malformed pair", () => {
    expect(parseDomainMatchResponse("{broken", aliases).ok).toBe(false);
    expect(parseDomainMatchResponse(JSON.stringify({ pairs: [{ ...match, reason: 2 }] }), aliases).ok)
      .toBe(false);
  });
});

describe("parseStoredDomainMatchPairs", () => {
  it("returns validated stored pairs or null", () => {
    expect(parseStoredDomainMatchPairs([stored, { ...stored, olderFindingId: "second" }]))
      .toEqual([stored, { ...stored, olderFindingId: "second" }]);
    expect(parseStoredDomainMatchPairs([stored, stored])).toBeNull();
    expect(parseStoredDomainMatchPairs([{ olderFindingId: "first" }])).toBeNull();
    expect(parseStoredDomainMatchPairs(null)).toBeNull();
  });
});
