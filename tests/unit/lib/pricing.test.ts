import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import {
  estimateCost,
  MODEL_PRICING,
  FALLBACK_MODEL,
} from "@/lib/usage/pricing";
import { log } from "@/lib/logger";

describe("estimateCost", () => {
  it("computes sonnet-4 cost correctly for 1M/1M tokens", () => {
    const cost = estimateCost("claude-sonnet-4-20250514", 1_000_000, 1_000_000);
    // 1M * $3 + 1M * $15 = $18
    expect(cost.toString()).toBe("18");
  });

  it("computes sonnet-4-6 cost correctly for small token counts", () => {
    const cost = estimateCost("claude-sonnet-4-6", 500, 100);
    expect(Number(cost.toFixed(6))).toBe(0.003);
  });

  it("computes opus-4 cost correctly for 1M/1M tokens", () => {
    const cost = estimateCost("claude-opus-4-20250514", 1_000_000, 1_000_000);
    // 1M * $15 + 1M * $75 = $90
    expect(cost.toString()).toBe("90");
  });

  it("computes haiku-4-5 cost correctly", () => {
    const cost = estimateCost("claude-haiku-4-5-20251001", 1_000_000, 1_000_000);
    // 1M * $1 + 1M * $5 = $6
    expect(cost.toString()).toBe("6");
  });

  it("scales linearly with small token counts", () => {
    const cost = estimateCost("claude-sonnet-4-20250514", 60_000, 6_000);
    // 60k * $3 / 1M + 6k * $15 / 1M = 0.18 + 0.09 = 0.27
    expect(Number(cost.toFixed(4))).toBe(0.27);
  });

  it("includes cache read and creation token pricing when provided", () => {
    const cost = estimateCost(
      "claude-sonnet-4-20250514",
      1_000_000,
      1_000_000,
      1_000_000,
      1_000_000
    );
    expect(cost.toString()).toBe("22.05");
  });

  it("falls back to opus pricing for unknown model + logs warn", () => {
    const cost = estimateCost("unknown-model-xyz", 1_000_000, 1_000_000);
    const fallback = MODEL_PRICING[FALLBACK_MODEL];
    expect(Number(cost)).toBe(fallback.inputPerM + fallback.outputPerM);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("Unknown model"),
      expect.objectContaining({ model: "unknown-model-xyz" })
    );
  });

  it("returns 0 for 0 tokens", () => {
    const cost = estimateCost("claude-sonnet-4-20250514", 0, 0);
    expect(Number(cost)).toBe(0);
  });
});
