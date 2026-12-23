import { describe, expect, it } from "vitest";
import { createHash } from "crypto";
import {
  assignFindingFingerprints,
  surrogateFingerprint,
  dedupeFindingRowsBySurrogate,
} from "@/lib/audit/fingerprint";
import { FindingSeverity } from "@/generated/prisma";

describe("surrogateFingerprint", () => {
  // Ground-truth values computed independently and verified to be byte-identical
  // to the SQL form of the formula:
  //   encode(sha256((auditResultId || source || coalesce(filePath,'') || title)::bytea), 'hex')
  // (confirmed against Postgres + `shasum -a 256`). If either side drifts, the
  // partial unique index stops deduping the surrogate against re-runs.
  it("matches the SQL formula on a known input (with filePath)", () => {
    expect(surrogateFingerprint("r1", "LLM", "src/a.ts", "Bug")).toBe(
      "001b5210f338b4864e6092173a8b367b4d73742480333eb1315e4e78f1799ad3"
    );
  });

  it("coalesces a null filePath to empty string, like the SQL coalesce", () => {
    expect(surrogateFingerprint("r1", "LLM", null, "Bug")).toBe(
      "5693583339b98060b22cd083f40c199a98d911e8a987c831f82a9c58e8651795"
    );
    // undefined behaves like null.
    expect(surrogateFingerprint("r1", "LLM", undefined, "Bug")).toBe(
      surrogateFingerprint("r1", "LLM", null, "Bug")
    );
  });

  it("is deterministic; distinct fields yield distinct hashes", () => {
    const a = surrogateFingerprint("r1", "LLM", "f.ts", "T");
    expect(surrogateFingerprint("r1", "LLM", "f.ts", "T")).toBe(a);
    // Swapping filePath/title changes the concatenation → different hash.
    expect(surrogateFingerprint("r1", "LLM", "T", "f.ts")).not.toBe(a);
    // NOTE: because fields are concatenated without a delimiter, inputs that
    // produce the same byte string collide by design (e.g. ("ab","c",…) vs
    // ("a","bc",…)) — this is the intended dedupe boundary.
  });

  it("equals a direct sha256 of the concatenation (formula contract)", () => {
    const expected = createHash("sha256")
      .update("ridSTATIC_ANALYZER" + "path/x.ts" + "Title")
      .digest("hex");
    expect(
      surrogateFingerprint("rid", "STATIC_ANALYZER", "path/x.ts", "Title")
    ).toBe(expected);
  });
});

describe("assignFindingFingerprints", () => {
  const row = (findingRef: string | null, title = "Bug") => ({ filePath: "src/a.ts", title, findingRef });
  const base = surrogateFingerprint("r1", "LLM", "src/a.ts", "Bug");
  const withRef = (ref: string) =>
    createHash("sha256").update(`r1LLMsrc/a.tsBug${ref}`).digest("hex");

  it("keeps the surrogate of every row when none collide, with or without an ID", () => {
    expect(assignFindingFingerprints("r1", "LLM", [row("H-01"), row(null, "Other bug")])).toEqual([
      base,
      surrogateFingerprint("r1", "LLM", "src/a.ts", "Other bug"),
    ]);
  });

  it("adds the ID to the later rows of a collision, in the order of the rows", () => {
    expect(assignFindingFingerprints("r1", "LLM", [row("H-01"), row("M-01"), row("M-02")])).toEqual([
      base,
      withRef("M-01"),
      withRef("M-02"),
    ]);
  });

  it("treats a fingerprint in `taken` like one of an earlier row, and leaves the set alone", () => {
    const taken = new Set([base]);
    expect(assignFindingFingerprints("r1", "LLM", [row("H-01"), row("M-01")], taken)).toEqual([
      withRef("H-01"),
      withRef("M-01"),
    ]);
    expect(taken).toEqual(new Set([base]));
  });

  // The unique index refuses these writes. A silent merge would lose a finding.
  it("returns the taken fingerprint for a row without an ID", () => {
    expect(assignFindingFingerprints("r1", "LLM", [row("H-01"), row(null)])).toEqual([base, base]);
  });

  it("returns the taken fingerprint when the one with the ID is taken too", () => {
    const taken = new Set([base, withRef("M-01")]);
    expect(assignFindingFingerprints("r1", "LLM", [row("M-01")], taken)).toEqual([withRef("M-01")]);
  });

  it("reads a missing file as an empty string", () => {
    const noFile = (filePath: null | undefined, findingRef: string) => ({ filePath, title: "Bug", findingRef });
    expect(assignFindingFingerprints("r1", "LLM", [noFile(null, "H-01"), noFile(undefined, "M-01")])).toEqual([
      surrogateFingerprint("r1", "LLM", null, "Bug"),
      createHash("sha256").update("r1LLMBugM-01").digest("hex"),
    ]);
  });
});

describe("dedupeFindingRowsBySurrogate", () => {
  const row = (fingerprint: string, severity: FindingSeverity, tag: string) => ({
    fingerprint,
    severity,
    tag,
  });

  it("collapses same-fingerprint rows, keeping the most severe", () => {
    const rows = [
      row("fp1", FindingSeverity.MEDIUM, "med"),
      row("fp1", FindingSeverity.CRITICAL, "crit"),
      row("fp2", FindingSeverity.LOW, "low"),
    ];
    const result = dedupeFindingRowsBySurrogate(rows);
    expect(result).toHaveLength(2);
    expect(result.find((r) => r.fingerprint === "fp1")?.tag).toBe("crit");
    expect(result.find((r) => r.fingerprint === "fp2")?.tag).toBe("low");
  });

  it("keeps the first row on a severity tie", () => {
    const rows = [
      row("fp1", FindingSeverity.HIGH, "first"),
      row("fp1", FindingSeverity.HIGH, "second"),
    ];
    const result = dedupeFindingRowsBySurrogate(rows);
    expect(result).toHaveLength(1);
    expect(result[0].tag).toBe("first");
  });

  it("passes distinct fingerprints through unchanged", () => {
    const rows = [
      row("a", FindingSeverity.LOW, "a"),
      row("b", FindingSeverity.HIGH, "b"),
    ];
    expect(dedupeFindingRowsBySurrogate(rows)).toHaveLength(2);
  });
});
