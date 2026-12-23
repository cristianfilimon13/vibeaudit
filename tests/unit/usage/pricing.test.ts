import { describe, expect, it } from "vitest";

import { computeNotionalCost, isKnownModel, P90_TOKENS } from "@/lib/usage/pricing";

describe("usage pricing helpers", () => {
  it("exposes the reconcile rescan batch estimate", () => {
    expect(P90_TOKENS.RECONCILE_RESCAN_PER_BATCH).toEqual({
      input: 40_000,
      output: 1_500,
    });
  });

  it("knows Anthropic models and excludes unknown models from notional cost", () => {
    expect(isKnownModel("claude-sonnet-4-6")).toBe(true);
    expect(isKnownModel("gpt-5.4")).toBe(false);

    const total = computeNotionalCost([
      {
        model: "claude-sonnet-4-6",
        inputTokens: 1_000,
        outputTokens: 100,
      },
      {
        model: "gpt-5.4",
        inputTokens: 100_000,
        outputTokens: 100_000,
      },
    ]);

    expect(total.toString()).toBe("0.0045");
  });
});
