/**
 * Curated OpenRouter models registry.
 *
 * Single source of truth for the OpenRouter models we expose in the engine
 * picker. It drives three things:
 *   1. the cascade model dropdown (UI),
 *   2. trigger-time validation (`isValidOpenRouterModel`),
 *   3. the pricing fallback when `GET /api/v1/models` is unavailable
 *      (`fallbackPricing`) — see `openrouter-pricing.ts`.
 *
 * Deliberately a leaf module: it imports nothing from the runtime so it is safe
 * to consume from both client (dropdown) and server (validation + pricing).
 *
 * `fallbackPricing` is expressed in **USD per token** (matching OpenRouter's
 * `/api/v1/models` `pricing.{prompt,completion}` shape), NOT per-million like the
 * Anthropic `MODEL_PRICING` table. We never fall back to `MODEL_PRICING` for an
 * OpenRouter model — that would report false Anthropic (Opus) prices.
 */

export interface OpenRouterModelPricing {
  /** USD per prompt (input) token. */
  promptPerToken: number;
  /** USD per completion (output) token. */
  completionPerToken: number;
}

export interface OpenRouterModel {
  /** OpenRouter model id, e.g. "xiaomi/mimo-v2.5-pro". Persisted on AuditRun.engineModel. */
  id: string;
  /** User-facing label for the dropdown + run history. */
  label: string;
  /** Hardcoded pricing used when the dynamic `/api/v1/models` fetch fails. */
  fallbackPricing: OpenRouterModelPricing;
}

/**
 * Curated list. Start with a single model (MiMo). Extend here to add models —
 * the dropdown, validation and pricing fallback all follow automatically.
 *
 * fallbackPricing values are a best-effort snapshot of OpenRouter's published
 * MiMo pricing; the live `/api/v1/models` fetch is the source of truth and this
 * only kicks in when that fetch fails. Re-confirm against OpenRouter when prices
 * move.
 */
export const OPENROUTER_MODELS: readonly [OpenRouterModel, ...OpenRouterModel[]] = [
  {
    id: "xiaomi/mimo-v2.5-pro",
    label: "MiMo V2.5 Pro",
    // USD/token. ~$0.30 / 1M input, ~$1.20 / 1M output (OpenRouter snapshot).
    fallbackPricing: {
      promptPerToken: 0.3 / 1_000_000,
      completionPerToken: 1.2 / 1_000_000,
    },
  },
  {
    id: "openai/gpt-5.6-luna",
    label: "GPT-5.6 Luna",
    // USD/token. $0.10 / 1M input, $0.60 / 1M output (OpenRouter snapshot, 2026-08-08, 50% launch discount).
    fallbackPricing: {
      promptPerToken: 0.1 / 1_000_000,
      completionPerToken: 0.6 / 1_000_000,
    },
  },
  {
    id: "x-ai/grok-4.6",
    label: "Grok 4.6",
    // USD/token. $2 / 1M input, $6 / 1M output (OpenRouter snapshot, 2026-08-15, base tier —
    // OpenRouter doubles both rates above 200K prompt tokens; this pricing module has no
    // tiered-by-length support, live or fallback, for any model).
    fallbackPricing: {
      promptPerToken: 2 / 1_000_000,
      completionPerToken: 6 / 1_000_000,
    },
  },
  {
    id: "deepseek/deepseek-v4-pro-0813",
    label: "DeepSeek V4 Pro 0813",
    // USD/token. $0.435 / 1M input, $0.87 / 1M output (OpenRouter snapshot, 2026-08-15).
    fallbackPricing: {
      promptPerToken: 0.435 / 1_000_000,
      completionPerToken: 0.87 / 1_000_000,
    },
  },
] as const;

/**
 * The model an OpenRouter call uses when the run names none: the first curated
 * entry. Pricing estimates read the same id, so an estimate and the call it
 * prices never name different models.
 */
export function defaultOpenRouterModelId(): string {
  return OPENROUTER_MODELS[0].id;
}

export function getOpenRouterModel(id: string): OpenRouterModel | undefined {
  // Exact match first, then prefix match for versioned IDs like "xiaomi/mimo-v2.5-pro-20260422"
  return (
    OPENROUTER_MODELS.find((m) => m.id === id) ??
    OPENROUTER_MODELS.find((m) => id.startsWith(m.id + "-"))
  );
}

export function isValidOpenRouterModel(id: string): boolean {
  return getOpenRouterModel(id) !== undefined;
}
