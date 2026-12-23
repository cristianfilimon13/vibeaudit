import { describe, it, expect } from "vitest";
import { matchDeterministic, type LineageMatchable } from "@/lib/audit/lineage/match";

type F = LineageMatchable & { id: string };

const f = (id: string, partial: Partial<F> = {}): F => ({
  id,
  domain: "SECURITY",
  filePath: "src/a.ts",
  title: "SQL injection",
  ...partial,
});

describe("matchDeterministic", () => {
  it("matches fresh and previous findings sharing a lineage key", () => {
    const fresh = [f("fresh-1")];
    const prev = [f("prev-1")];

    const res = matchDeterministic(fresh, prev);

    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]!.fresh.map((x) => x.id)).toEqual(["fresh-1"]);
    expect(res.matched[0]!.previous.map((x) => x.id)).toEqual(["prev-1"]);
    expect(res.residualFresh).toHaveLength(0);
    expect(res.residualPrev).toHaveLength(0);
  });

  it("ignores line number when matching (same key, moved code)", () => {
    const fresh = [f("fresh-1")];
    const prev = [f("prev-1")];
    const res = matchDeterministic(fresh, prev);
    expect(res.matched).toHaveLength(1);
  });

  it("partitions residuals on both sides", () => {
    const fresh = [f("fresh-1", { title: "New only issue" })];
    const prev = [f("prev-1", { title: "Old only issue" })];

    const res = matchDeterministic(fresh, prev);

    expect(res.matched).toHaveLength(0);
    expect(res.residualFresh.map((x) => x.id)).toEqual(["fresh-1"]);
    expect(res.residualPrev.map((x) => x.id)).toEqual(["prev-1"]);
  });

  it("groups multiple fresh duplicates under one matched key", () => {
    const fresh = [f("fresh-1"), f("fresh-2")];
    const prev = [f("prev-1")];

    const res = matchDeterministic(fresh, prev);

    expect(res.matched).toHaveLength(1);
    expect(res.matched[0]!.fresh.map((x) => x.id).sort()).toEqual(["fresh-1", "fresh-2"]);
    expect(res.residualFresh).toHaveLength(0);
  });

  it("handles empty inputs", () => {
    expect(matchDeterministic<F, F>([], [])).toEqual({
      matched: [],
      residualFresh: [],
      residualPrev: [],
    });
  });

  it("a fresh finding in a different file is residual, not matched", () => {
    const fresh = [f("fresh-1", { filePath: "src/b.ts" })];
    const prev = [f("prev-1", { filePath: "src/a.ts" })];

    const res = matchDeterministic(fresh, prev);

    expect(res.matched).toHaveLength(0);
    expect(res.residualFresh.map((x) => x.id)).toEqual(["fresh-1"]);
    expect(res.residualPrev.map((x) => x.id)).toEqual(["prev-1"]);
  });
});
