import { describe, expect, it } from "vitest";

import { formatCost, formatTokenEstimate, formatTokens } from "@/lib/usage/format";

describe("formatCost", () => {
  it("formats zero and sub-cent costs like the legacy formatter", () => {
    expect(formatCost(0)).toBe("< $0.01");
    expect(formatCost(0.004)).toBe("< $0.01");
  });

  it("formats normal dollar values to two decimals", () => {
    expect(formatCost(0.5)).toBe("$0.50");
    expect(formatCost(1)).toBe("$1.00");
    expect(formatCost(12.345)).toBe("$12.35");
  });

  it("formats large dollar values without compacting", () => {
    expect(formatCost(1234.5)).toBe("$1234.50");
  });
});

describe("formatTokens", () => {
  it("formats small token counts exactly", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
  });

  it("formats thousands with K suffix", () => {
    expect(formatTokens(1000)).toBe("1K");
    expect(formatTokens(55_500)).toBe("55.5K");
  });

  it("formats millions with M suffix", () => {
    expect(formatTokens(1_000_000)).toBe("1.00M");
    expect(formatTokens(2_345_678)).toBe("2.35M");
  });
});

// A run estimate is rough, so it shows two significant digits: "~77M tokens",
// not "~77.11M tokens". Telemetry keeps the precise formatTokens.
describe("formatTokenEstimate", () => {
  it("keeps small counts as plain digits", () => {
    expect(formatTokenEstimate(0)).toBe("0");
    expect(formatTokenEstimate(999)).toBe("1K");
    expect(formatTokenEstimate(25)).toBe("25");
  });

  it("rounds thousands to two significant digits", () => {
    expect(formatTokenEstimate(700_000)).toBe("700K");
    expect(formatTokenEstimate(858_400)).toBe("860K");
    expect(formatTokenEstimate(55_500)).toBe("56K");
  });

  it("rounds millions to two significant digits", () => {
    expect(formatTokenEstimate(77_110_000)).toBe("77M");
    expect(formatTokenEstimate(2_345_678)).toBe("2.3M");
    expect(formatTokenEstimate(1_000_000)).toBe("1M");
  });
});
