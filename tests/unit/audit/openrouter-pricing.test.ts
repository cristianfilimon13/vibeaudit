import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const redisGet = vi.hoisted(() => vi.fn());
const redisSet = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());
const warnMock = vi.hoisted(() => vi.fn());

// Set to make getRedisConnection throw, like a missing REDIS_URL.
const redisClientError = vi.hoisted(() => ({ current: null as Error | null }));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => {
    if (redisClientError.current) throw redisClientError.current;
    return {
      get: redisGet,
      set: redisSet,
    };
  },
}));

vi.mock("@/lib/logger", () => ({
  log: {
    warn: warnMock,
  },
}));

describe("openrouter-pricing", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    process.env.OPENROUTER_API_KEY = "or-test-key";
    redisGet.mockResolvedValue(null);
    redisSet.mockResolvedValue("OK");
  });

  it("computes cost from dynamic OpenRouter pricing and caches the response", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: "xiaomi/mimo-v2.5-pro",
            pricing: { prompt: "0.0000004", completion: "0.0000015" },
          },
        ],
      }),
    });

    const { computeOpenRouterCost, getOpenRouterPricing } = await import(
      "@/lib/audit/openrouter-pricing"
    );

    await expect(getOpenRouterPricing("xiaomi/mimo-v2.5-pro")).resolves.toEqual({
      promptPerToken: 0.0000004,
      completionPerToken: 0.0000015,
    });

    const cost = await computeOpenRouterCost("xiaomi/mimo-v2.5-pro", 1000, 200);
    expect(cost.toString()).toBe("0.0007");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(redisSet).toHaveBeenCalledWith(
      "openrouter:models:pricing",
      JSON.stringify({
        "xiaomi/mimo-v2.5-pro": {
          promptPerToken: 0.0000004,
          completionPerToken: 0.0000015,
        },
      }),
      "EX",
      21600
    );
  });

  it("uses the Redis cache without fetching again inside the TTL window", async () => {
    redisGet.mockResolvedValue(
      JSON.stringify({
        "xiaomi/mimo-v2.5-pro": {
          promptPerToken: 0.0000005,
          completionPerToken: 0.000002,
        },
      })
    );

    const { getOpenRouterPricing } = await import("@/lib/audit/openrouter-pricing");

    await expect(getOpenRouterPricing("xiaomi/mimo-v2.5-pro")).resolves.toEqual({
      promptPerToken: 0.0000005,
      completionPerToken: 0.000002,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(redisSet).not.toHaveBeenCalled();
  });

  it("falls back to the curated model pricing when fetch fails", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    const { computeOpenRouterCost, getOpenRouterPricing } = await import(
      "@/lib/audit/openrouter-pricing"
    );

    await expect(getOpenRouterPricing("xiaomi/mimo-v2.5-pro")).resolves.toEqual({
      promptPerToken: 0.3 / 1_000_000,
      completionPerToken: 1.2 / 1_000_000,
    });

    const cost = await computeOpenRouterCost("xiaomi/mimo-v2.5-pro", 1_000_000, 1_000_000);
    expect(cost.toString()).toBe("1.5");
    expect(warnMock).toHaveBeenCalledWith(
      "OpenRouter pricing fetch failed, using curated fallback",
      expect.objectContaining({ model: "xiaomi/mimo-v2.5-pro" })
    );
  });
});

const LIVE_LIST = {
  ok: true,
  json: async () => ({
    data: [
      {
        id: "xiaomi/mimo-v2.5-pro",
        pricing: { prompt: "0.0000004", completion: "0.0000015" },
      },
    ],
  }),
};

const LIVE_PRICE = { promptPerToken: 0.0000004, completionPerToken: 0.0000015 };

describe("openrouter-pricing: the cache never blocks the price", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    process.env.OPENROUTER_API_KEY = "or-test-key";
    redisGet.mockResolvedValue(null);
    redisSet.mockResolvedValue("OK");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a cache read that never answers falls to the live list after 5 s", async () => {
    vi.useFakeTimers();
    redisGet.mockReturnValue(new Promise(() => {}));
    fetchMock.mockResolvedValue(LIVE_LIST);
    const { getOpenRouterPricing } = await import("@/lib/audit/openrouter-pricing");

    let price: unknown;
    void getOpenRouterPricing("xiaomi/mimo-v2.5-pro").then((value) => {
      price = value;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(price).toEqual(LIVE_PRICE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(
      "OpenRouter pricing cache read failed, using the live list",
      expect.objectContaining({ model: "xiaomi/mimo-v2.5-pro" })
    );
  });

  it("a cache write that never answers still returns the live price", async () => {
    vi.useFakeTimers();
    redisSet.mockReturnValue(new Promise(() => {}));
    fetchMock.mockResolvedValue(LIVE_LIST);
    const { getOpenRouterPricing } = await import("@/lib/audit/openrouter-pricing");

    let price: unknown;
    void getOpenRouterPricing("xiaomi/mimo-v2.5-pro").then((value) => {
      price = value;
    });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(redisSet).toHaveBeenCalledTimes(1);
    expect(price).toEqual(LIVE_PRICE);
    expect(warnMock).toHaveBeenCalledWith(
      "OpenRouter pricing cache write failed",
      expect.objectContaining({ error: expect.any(String) })
    );
  });

  it("a failed cache write keeps the live price, not the curated one", async () => {
    redisSet.mockRejectedValue(new Error("READONLY"));
    fetchMock.mockResolvedValue(LIVE_LIST);
    const { getOpenRouterPricing } = await import("@/lib/audit/openrouter-pricing");

    await expect(getOpenRouterPricing("xiaomi/mimo-v2.5-pro")).resolves.toEqual(LIVE_PRICE);
  });

  it("a Redis that throws on read gives the live price", async () => {
    redisGet.mockRejectedValue(new Error("ECONNREFUSED"));
    fetchMock.mockResolvedValue(LIVE_LIST);
    const { getOpenRouterPricing } = await import("@/lib/audit/openrouter-pricing");

    await expect(getOpenRouterPricing("xiaomi/mimo-v2.5-pro")).resolves.toEqual(LIVE_PRICE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the estimate before a call still throws for a model with no price", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));
    const { computeOpenRouterCost } = await import("@/lib/audit/openrouter-pricing");

    await expect(computeOpenRouterCost("vendor/unknown-model", 1000, 100)).rejects.toThrow(
      /no fallback pricing/
    );
  });
});

describe("priceOpenRouterCall", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    process.env.OPENROUTER_API_KEY = "or-test-key";
    redisGet.mockResolvedValue(null);
    redisSet.mockResolvedValue("OK");
  });

  afterEach(() => {
    vi.useRealTimers();
    redisClientError.current = null;
  });

  it("prices a known model from the live list, with no fallback flag", async () => {
    fetchMock.mockResolvedValue(LIVE_LIST);
    const { priceOpenRouterCall } = await import("@/lib/audit/openrouter-pricing");

    await expect(priceOpenRouterCall("xiaomi/mimo-v2.5-pro", 1000, 200)).resolves.toEqual({
      costUsd: 0.0007,
      pricingFallback: false,
    });
  });

  it("uses the curated price of a known model when the live list is down, with no fallback flag", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));
    const { priceOpenRouterCall } = await import("@/lib/audit/openrouter-pricing");

    await expect(
      priceOpenRouterCall("xiaomi/mimo-v2.5-pro", 1_000_000, 1_000_000)
    ).resolves.toEqual({ costUsd: 1.5, pricingFallback: false });
  });

  it("prices an unknown model at the conservative fallback, flags it and warns", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));
    const { priceOpenRouterCall } = await import("@/lib/audit/openrouter-pricing");
    const { FALLBACK_MODEL, estimateCost } = await import("@/lib/usage/pricing");

    const price = await priceOpenRouterCall("vendor/unknown-model", 1000, 100);

    expect(price).toEqual({
      costUsd: Number(estimateCost(FALLBACK_MODEL, 1000, 100).toString()),
      pricingFallback: true,
    });
    expect(Number.isFinite(price.costUsd)).toBe(true);
    expect(price.costUsd).toBeGreaterThan(0);
    expect(warnMock).toHaveBeenCalledWith(
      "OpenRouter call priced at the conservative fallback",
      expect.objectContaining({
        model: "vendor/unknown-model",
        fallbackModel: FALLBACK_MODEL,
        reason: expect.stringContaining("no fallback pricing"),
      })
    );
  });

  it("an unknown model missing from a working live list gets the conservative fallback too", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: "other/model", pricing: { prompt: "0.000001", completion: "0.000002" } }],
      }),
    });
    const { priceOpenRouterCall } = await import("@/lib/audit/openrouter-pricing");

    await expect(priceOpenRouterCall("vendor/unknown-model", 1000, 100)).resolves.toMatchObject({
      pricingFallback: true,
    });
  });

  it("never throws: a cache that never answers and no live list still give a price", async () => {
    vi.useFakeTimers();
    redisGet.mockReturnValue(new Promise(() => {}));
    redisSet.mockReturnValue(new Promise(() => {}));
    fetchMock.mockRejectedValue(new Error("network down"));
    const { priceOpenRouterCall } = await import("@/lib/audit/openrouter-pricing");

    let price: unknown;
    let failure: unknown;
    void priceOpenRouterCall("vendor/unknown-model", 1000, 100).then(
      (value) => {
        price = value;
      },
      (error: unknown) => {
        failure = error;
      }
    );
    await vi.advanceTimersByTimeAsync(5_000);

    expect(failure).toBeUndefined();
    expect(price).toMatchObject({ pricingFallback: true });
  });

  it.each([
    ["NaN", Number.NaN],
    ["negative", -5],
    ["null", null as unknown as number],
  ])("a %s token count gives a finite, flagged price and never throws", async (_label, bad) => {
    fetchMock.mockResolvedValue(LIVE_LIST);
    const { priceOpenRouterCall } = await import("@/lib/audit/openrouter-pricing");

    const price = await priceOpenRouterCall("xiaomi/mimo-v2.5-pro", bad, 200);

    expect(price.pricingFallback).toBe(true);
    expect(Number.isFinite(price.costUsd)).toBe(true);
    expect(price.costUsd).toBeGreaterThanOrEqual(0);
  });

  it("never throws when the Redis client cannot be created", async () => {
    redisClientError.current = new Error("REDIS_URL is required in production/test environments");
    fetchMock.mockRejectedValue(new Error("network down"));
    const { priceOpenRouterCall } = await import("@/lib/audit/openrouter-pricing");

    await expect(priceOpenRouterCall("vendor/unknown-model", 1000, 100)).resolves.toMatchObject({
      pricingFallback: true,
    });
  });
});
