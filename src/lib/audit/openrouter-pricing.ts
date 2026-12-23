import { Prisma } from "@/generated/prisma";
import { log } from "@/lib/logger";
import { getRedisConnection } from "@/lib/queue/client";
import { getOpenRouterModel, type OpenRouterModelPricing } from "@/lib/audit/openrouter-models";
import { FALLBACK_MODEL, estimateCost } from "@/lib/usage/pricing";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";

const OPENROUTER_PRICING_CACHE_KEY = "openrouter:models:pricing";
const OPENROUTER_PRICING_CACHE_TTL_SECONDS = 6 * 60 * 60;
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_MODELS_TIMEOUT_MS = 10_000;

/** The price of one OpenRouter call that already ran. */
export type OpenRouterCallPrice = {
  costUsd: number;
  /** True when no OpenRouter price was found and the conservative price applies. */
  pricingFallback: boolean;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface OpenRouterModelsResponse {
  data?: Array<{
    id?: string;
    pricing?: {
      prompt?: string;
      completion?: string;
    };
  }>;
}

function parsePrice(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function pickFallbackPricing(model: string): OpenRouterModelPricing {
  const fallback = getOpenRouterModel(model)?.fallbackPricing;
  if (fallback) return fallback;

  throw new Error(`Unknown OpenRouter model "${model}" has no fallback pricing.`);
}

function parsePricingMap(payload: string): Record<string, OpenRouterModelPricing> | null {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (!parsed || typeof parsed !== "object") return null;

    const entries = Object.entries(parsed);
    const pricingMap: Record<string, OpenRouterModelPricing> = {};

    for (const [model, pricing] of entries) {
      if (!pricing || typeof pricing !== "object") return null;
      const promptPerToken = parsePrice(
        (pricing as { promptPerToken?: string }).promptPerToken
      );
      const completionPerToken = parsePrice(
        (pricing as { completionPerToken?: string }).completionPerToken
      );

      if (promptPerToken === null || completionPerToken === null) return null;

      pricingMap[model] = { promptPerToken, completionPerToken };
    }

    return pricingMap;
  } catch {
    return null;
  }
}

function serializePricingMap(
  pricingMap: Record<string, OpenRouterModelPricing>
): string {
  return JSON.stringify(pricingMap);
}

async function fetchPricingMap(): Promise<Record<string, OpenRouterModelPricing>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OPENROUTER_MODELS_TIMEOUT_MS);

  try {
    const response = await fetch(OPENROUTER_MODELS_URL, {
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY ?? ""}`,
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`OpenRouter /models returned ${response.status}`);
    }

    const payload = (await response.json()) as OpenRouterModelsResponse;
    const pricingMap: Record<string, OpenRouterModelPricing> = {};

    for (const model of payload.data ?? []) {
      if (!model.id) continue;
      const promptPerToken = parsePrice(model.pricing?.prompt);
      const completionPerToken = parsePrice(model.pricing?.completion);
      if (promptPerToken === null || completionPerToken === null) continue;

      pricingMap[model.id] = { promptPerToken, completionPerToken };
    }

    return pricingMap;
  } finally {
    clearTimeout(timeout);
  }
}

// The shared Redis client retries a command forever while it reconnects, so the
// cache read and write each get a deadline. A cache that is down or does not
// answer never blocks a price: the read falls to the live list, and a failed
// write keeps the live price already fetched.
async function readCachedPricingMap(
  model: string
): Promise<Record<string, OpenRouterModelPricing> | null> {
  try {
    const cached = await withTimeout(
      getRedisConnection().get(OPENROUTER_PRICING_CACHE_KEY),
      REDIS_TIMEOUT_MS
    );
    return cached ? parsePricingMap(cached) : null;
  } catch (error) {
    log.warn("OpenRouter pricing cache read failed, using the live list", {
      model,
      error: errorMessage(error),
    });
    return null;
  }
}

async function writeCachedPricingMap(
  pricingMap: Record<string, OpenRouterModelPricing>
): Promise<void> {
  try {
    await withTimeout(
      getRedisConnection().set(
        OPENROUTER_PRICING_CACHE_KEY,
        serializePricingMap(pricingMap),
        "EX",
        OPENROUTER_PRICING_CACHE_TTL_SECONDS
      ),
      REDIS_TIMEOUT_MS
    );
  } catch (error) {
    log.warn("OpenRouter pricing cache write failed", { error: errorMessage(error) });
  }
}

export async function getOpenRouterPricing(
  model: string
): Promise<OpenRouterModelPricing> {
  const cachedPricingMap = await readCachedPricingMap(model);

  if (cachedPricingMap?.[model]) {
    return cachedPricingMap[model];
  }

  try {
    const pricingMap = await fetchPricingMap();
    if (Object.keys(pricingMap).length > 0) {
      await writeCachedPricingMap(pricingMap);
    }

    if (pricingMap[model]) {
      return pricingMap[model];
    }

    log.warn("OpenRouter pricing missing model, using curated fallback", { model });
  } catch (error) {
    log.warn("OpenRouter pricing fetch failed, using curated fallback", {
      model,
      error: errorMessage(error),
    });
  }

  return pickFallbackPricing(model);
}

/**
 * The cost of an OpenRouter call at OpenRouter prices. It throws when the model
 * has no price, so an estimate before a call stops the launch of a model that
 * cannot be priced. A call that already ran is priced by `priceOpenRouterCall`.
 */
export async function computeOpenRouterCost(
  model: string,
  inputTokens: number,
  outputTokens: number
): Promise<Prisma.Decimal> {
  const pricing = await getOpenRouterPricing(model);

  const input = new Prisma.Decimal(inputTokens).times(pricing.promptPerToken);
  const output = new Prisma.Decimal(outputTokens).times(pricing.completionPerToken);

  return input.plus(output);
}

function isTokenCount(count: number): boolean {
  return Number.isFinite(count) && count >= 0;
}

/**
 * The cost of an OpenRouter call that already ran and was paid. It never throws:
 * a pricing error never discards a paid answer. The order is the cache, the live
 * list, the model's curated price, then the conservative price: the price of
 * FALLBACK_MODEL (usage/pricing.ts), the dearest Anthropic model in the table.
 * It over-counts most models; a model priced above it is under-counted.
 * `pricingFallback` says it applied, so the ledger row can carry the flag. A
 * token count that is not a finite, non-negative number also gets the
 * conservative price, with that count read as 0.
 */
export async function priceOpenRouterCall(
  model: string,
  inputTokens: number,
  outputTokens: number
): Promise<OpenRouterCallPrice> {
  let reason = `invalid token count ${String(inputTokens)}/${String(outputTokens)}`;
  if (isTokenCount(inputTokens) && isTokenCount(outputTokens)) {
    try {
      const cost = await computeOpenRouterCost(model, inputTokens, outputTokens);
      if (cost.isFinite() && !cost.lessThan(0)) {
        return { costUsd: Number(cost.toString()), pricingFallback: false };
      }
      reason = `unusable cost ${cost.toString()}`;
    } catch (error) {
      reason = errorMessage(error);
    }
  }

  log.warn("OpenRouter call priced at the conservative fallback", {
    model,
    reason,
    fallbackModel: FALLBACK_MODEL,
  });
  const input = isTokenCount(inputTokens) ? inputTokens : 0;
  const output = isTokenCount(outputTokens) ? outputTokens : 0;
  return {
    costUsd: Number(estimateCost(FALLBACK_MODEL, input, output).toString()),
    pricingFallback: true,
  };
}
