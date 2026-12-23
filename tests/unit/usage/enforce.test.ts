import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

import {
  DEFAULT_AUDIT_DOMAIN_COUNT,
  estimateJobCost,
  estimateRunOverheadCost,
} from "@/lib/usage/enforce";
import { estimateCost, P90_TOKENS } from "@/lib/usage/pricing";
import { DEFAULT_CLAUDE_MODEL } from "@/lib/audit/models";

describe("estimateJobCost — AUDIT_FULL domain count (B6)", () => {
  it("defaults to DEFAULT_AUDIT_DOMAIN_COUNT (16) domains for a full run", () => {
    expect(DEFAULT_AUDIT_DOMAIN_COUNT).toBe(16);

    const expected = estimateCost(
      DEFAULT_CLAUDE_MODEL,
      P90_TOKENS.AUDIT_PER_DOMAIN.input * 16,
      P90_TOKENS.AUDIT_PER_DOMAIN.output * 16
    );

    expect(estimateJobCost("AUDIT_FULL").toString()).toBe(expected.toString());
    // Sanity: 16 × ($0.18 input + $0.09 output) = $4.32 base.
    expect(estimateJobCost("AUDIT_FULL").toString()).toBe("4.32");
  });

  it("scales linearly with an explicit domainCount override", () => {
    const full = estimateJobCost("AUDIT_FULL");
    const single = estimateJobCost("AUDIT_FULL", { domainCount: 1 });

    expect(full.toString()).toBe(single.times(16).toString());
  });
});

describe("estimateRunOverheadCost", () => {
  it("returns only reviewer budget for non-comparative runs", () => {
    expect(estimateRunOverheadCost({ comparative: false }).toString()).toBe("0.5");
  });

  it("adds match and rescan batch estimates for comparative runs", () => {
    const expected = estimateCost(DEFAULT_CLAUDE_MODEL, 40_000, 1_500)
      .times(3)
      .plus(0.75);

    expect(
      estimateRunOverheadCost({
        comparative: true,
        prevOpenFindingCount: 25,
      }).toString()
    ).toBe(expected.toString());
  });
});
