import { describe, expect, it } from "vitest";

import {
  OPENROUTER_MODELS,
  getOpenRouterModel,
  isValidOpenRouterModel,
} from "@/lib/audit/openrouter-models";

describe("openrouter-models registry", () => {
  it("exposes a non-empty curated list", () => {
    expect(OPENROUTER_MODELS.length).toBeGreaterThan(0);
  });

  it("includes the MiMo model", () => {
    expect(isValidOpenRouterModel("xiaomi/mimo-v2.5-pro")).toBe(true);
  });

  it("includes the Grok 4.6 model", () => {
    expect(isValidOpenRouterModel("x-ai/grok-4.6")).toBe(true);
    expect(getOpenRouterModel("x-ai/grok-4.6")?.label).toBe("Grok 4.6");
  });

  it("includes the DeepSeek V4 Pro 0813 model", () => {
    expect(isValidOpenRouterModel("deepseek/deepseek-v4-pro-0813")).toBe(true);
    expect(getOpenRouterModel("deepseek/deepseek-v4-pro-0813")?.label).toBe(
      "DeepSeek V4 Pro 0813"
    );
  });

  it("rejects unknown model ids", () => {
    expect(isValidOpenRouterModel("openai/gpt-4o")).toBe(false);
    expect(isValidOpenRouterModel("")).toBe(false);
  });

  it("looks up a model by id and returns undefined for unknown ids", () => {
    expect(getOpenRouterModel("xiaomi/mimo-v2.5-pro")?.label).toBe("MiMo V2.5 Pro");
    expect(getOpenRouterModel("nope/nope")).toBeUndefined();
  });

  it("every entry has finite positive fallback pricing", () => {
    for (const model of OPENROUTER_MODELS) {
      expect(Number.isFinite(model.fallbackPricing.promptPerToken)).toBe(true);
      expect(Number.isFinite(model.fallbackPricing.completionPerToken)).toBe(true);
      expect(model.fallbackPricing.promptPerToken).toBeGreaterThan(0);
      expect(model.fallbackPricing.completionPerToken).toBeGreaterThan(0);
    }
  });
});
