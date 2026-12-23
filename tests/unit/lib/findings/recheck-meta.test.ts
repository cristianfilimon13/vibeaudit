import { describe, it, expect } from "vitest";
import { readRecheckMeta, mergeRecheckMeta, type RecheckMeta } from "@/lib/findings/recheck-meta";

const sample: RecheckMeta = {
  verdict: "FIXED",
  evidence: { file: "src/a.ts", line: 10, quote: "const safe = sanitize(x);" },
  reasoning: "Input is now sanitized at the call-site.",
  note: false,
  at: "2026-06-13T10:00:00.000Z",
  trigger: "manual_recheck",
};

describe("readRecheckMeta", () => {
  it("returns null for null / non-object / absent recheck", () => {
    expect(readRecheckMeta(null)).toBeNull();
    expect(readRecheckMeta("nope")).toBeNull();
    expect(readRecheckMeta({})).toBeNull();
    expect(readRecheckMeta({ redactedFields: {} })).toBeNull();
  });

  it("returns null for a malformed recheck blob (bad verdict / missing at)", () => {
    expect(readRecheckMeta({ recheck: { verdict: "MAYBE", at: "x" } })).toBeNull();
    expect(readRecheckMeta({ recheck: { verdict: "FIXED" } })).toBeNull();
  });

  it("reads a valid blob and tolerates a bad trigger", () => {
    const meta = readRecheckMeta({
      recheck: {
        verdict: "STILL_PRESENT",
        evidence: null,
        reasoning: "Automated re-verification failed; kept as still-present.",
        note: true,
        at: sample.at,
        trigger: "garbage",
      },
    });
    expect(meta).toEqual({
      verdict: "STILL_PRESENT",
      evidence: null,
      reasoning: "Automated re-verification failed; kept as still-present.",
      note: true,
      at: sample.at,
      trigger: "manual_recheck",
    });
  });

  it("defaults reasoning to '' for legacy blobs written before the field existed", () => {
    const meta = readRecheckMeta({
      recheck: { verdict: "FIXED", evidence: null, note: false, at: sample.at, trigger: "reconcile" },
    });
    expect(meta?.reasoning).toBe("");
  });

  it("round-trips the failed flag, and leaves it out of a real verdict", () => {
    const failed: RecheckMeta = { ...sample, verdict: "STILL_PRESENT", evidence: null, failed: true };
    expect(readRecheckMeta(mergeRecheckMeta(null, failed))).toEqual(failed);
    expect(readRecheckMeta(mergeRecheckMeta(null, sample))).not.toHaveProperty("failed");
  });
});

describe("mergeRecheckMeta", () => {
  it("preserves a pre-existing redactedFields key while writing recheck", () => {
    const merged = mergeRecheckMeta({ redactedFields: { description: "[REDACTED]" } }, sample) as Record<
      string,
      unknown
    >;
    expect(merged.redactedFields).toEqual({ description: "[REDACTED]" });
    expect(merged.recheck).toEqual(sample);
  });

  it("handles null / array / primitive existing metadata", () => {
    expect((mergeRecheckMeta(null, sample) as Record<string, unknown>).recheck).toEqual(sample);
    expect((mergeRecheckMeta([1, 2], sample) as Record<string, unknown>).recheck).toEqual(sample);
    expect((mergeRecheckMeta("x", sample) as Record<string, unknown>).recheck).toEqual(sample);
  });

  it("round-trips: readRecheckMeta(mergeRecheckMeta(prev, m)) deep-equals m", () => {
    const prev = { redactedFields: { suggestion: "[REDACTED]" } };
    expect(readRecheckMeta(mergeRecheckMeta(prev, sample))).toEqual(sample);
  });
});
