import Anthropic from "@anthropic-ai/sdk";
import { classifyStopReason, endOfAnswer, type AnswerCompletion } from "@/lib/audit/answer-integrity";
import { getAuditModel } from "@/lib/audit/models";
import {
  classifyAnthropicError,
  KeyInvalidError,
  normalizeAnthropicKeyError,
} from "@/lib/audit/anthropic-key";
import { anthropicCircuitBreaker } from "@/lib/audit/circuit-breaker";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";

let client: Anthropic | null = null;

function getClient(apiKey?: string): Anthropic {
  // maxRetries: 0 — our typed retry loop (classifyAnthropicError-gated, with
  // backoff) is the single retry authority. Without this the SDK's built-in
  // retry (default 2) would stack underneath, fanning one logical attempt out
  // to ~3 HTTP calls and making the circuit breaker undercount real failures.
  if (apiKey) return new Anthropic({ apiKey, maxRetries: 0 });
  if (!client) {
    client = new Anthropic({
      apiKey: validateEnv().ANTHROPIC_API_KEY,
      maxRetries: 0,
    });
  }
  return client;
}

const DEFAULT_MAX_ATTEMPTS = 2;
const RETRY_BASE_MS = 1_000;
const RETRY_CAP_MS = 30_000;

/**
 * Exponential backoff with additive jitter, capped. `retryIndex` is the
 * zero-based retry number (0 = first retry). The jitter never reduces the delay
 * below the exponential floor, so the first retry always waits ≥ `baseMs`.
 */
export function computeRetryDelayMs(
  retryIndex: number,
  baseMs = RETRY_BASE_MS,
  capMs = RETRY_CAP_MS
): number {
  const exp = Math.min(capMs, baseMs * 2 ** retryIndex);
  const jitter = Math.random() * baseMs * 0.1;
  return Math.min(capMs, exp + jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ClaudeResponse {
  content: string;
  tokensUsed: number;
  inputTokens: number;
  outputTokens: number;
  model: string;
  durationMs: number;
  // Optional rich telemetry — populated by engines that have it (CLI, SDK).
  // Plain API responses leave these undefined.
  turnCount?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  exhaustedMaxTurns?: boolean;
  /**
   * How the engine ended the answer. `runDomain` refuses an interrupted one
   * (ADR-47); the quality calls ignore the field. Absent means `unknown`.
   */
  completion?: AnswerCompletion;
  costUsd?: number;
  /**
   * OpenRouter only: true when `costUsd` is the conservative fallback price,
   * because no OpenRouter price was found for the model after the paid call.
   */
  pricingFallback?: boolean;
}

export async function sendPrompt(
  systemPrompt: string,
  userContent: string,
  options?: {
    timeoutMs?: number;
    apiKey?: string;
    keySource?: "managed" | "byok";
    model?: string;
    temperature?: number;
    signal?: AbortSignal;
    /** Bounded attempts for typed-retryable errors. Default 2 for claude_api. */
    maxAttempts?: number;
  }
): Promise<ClaudeResponse> {
  const claude = getClient(options?.apiKey);
  const timeoutMs = options?.timeoutMs ?? 240_000;
  const model = options?.model ?? getAuditModel();
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  // The breaker guards only the shared managed key. BYOK calls use the user's
  // own key/quota, so their failures must not trip the breaker for managed
  // audits (or other tenants) and an open breaker must not block a BYOK run.
  const useBreaker = options?.keySource !== "byok";

  log.apiCall("Claude", "messages.create", {
    systemLength: systemPrompt.length,
    userLength: userContent.length,
    keySource: options?.keySource ?? "managed",
    model,
    temperature: options?.temperature,
  });

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const start = Date.now();
    // Fast-fail against a downed API before making the HTTP call. Thrown
    // outside the try so it propagates unmodified (not reclassified/retried).
    if (useBreaker) anthropicCircuitBreaker.assertCanProceed();
    try {
      // The SDK `{ timeout }` aborts the underlying HTTP request when it fires
      // (surfacing as APIConnectionTimeoutError) — no orphaned spend — and the
      // optional `signal` lets a caller (run-cancel / watchdog) cancel an
      // in-flight request immediately. Both replace the old `Promise.race`,
      // which resolved the race but never cancelled the upstream call.
      const response = await claude.messages.create(
        {
          model,
          max_tokens: 8192,
          ...(options?.temperature !== undefined && {
            temperature: options.temperature,
          }),
          system: systemPrompt,
          messages: [{ role: "user", content: userContent }],
        },
        {
          timeout: timeoutMs,
          ...(options?.signal && { signal: options.signal }),
        }
      );

      if (useBreaker) anthropicCircuitBreaker.recordSuccess();

      const durationMs = Date.now() - start;
      // An answer can hold more than one text block, or none (a refusal). The
      // stop reason speaks for the whole message, so all its text goes on.
      const content = response.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      const inputTokens = response.usage?.input_tokens ?? 0;
      const outputTokens = response.usage?.output_tokens ?? 0;
      const tokensUsed = inputTokens + outputTokens;

      log.apiCall("Claude", "messages.create completed", {
        tokensUsed,
        inputTokens,
        outputTokens,
        durationMs,
        keySource: options?.keySource ?? "managed",
      });

      return {
        content,
        tokensUsed,
        inputTokens,
        outputTokens,
        model: response.model ?? model,
        durationMs,
        completion: endOfAnswer(content, classifyStopReason(response.stop_reason)),
      };
    } catch (error) {
      const classification = classifyAnthropicError(error);
      // Only retryable classes (an outage signal) count toward opening the
      // breaker; auth / bad-request are the caller's problem, not an outage.
      if (useBreaker) anthropicCircuitBreaker.recordFailure(classification.retryable);
      // Retry only typed-retryable classes (rate_limit / overloaded / network /
      // timeout), bounded by maxAttempts, and never once the caller has aborted.
      const canRetry =
        classification.retryable &&
        attempt < maxAttempts &&
        !options?.signal?.aborted;

      if (canRetry) {
        const delayMs = computeRetryDelayMs(attempt - 1);
        log.debug("[Claude] retrying after retryable error", {
          attempt,
          kind: classification.kind,
          delayMs,
        });
        await sleep(delayMs);
        options?.signal?.throwIfAborted();
        continue;
      }

      log.apiError("Claude", "messages.create", error);
      // A BYOK auth failure is a typed KeyInvalid signal (the runner uses it to
      // flip the key status + FAIL the run). Managed-key auth failures are a
      // platform misconfiguration and surface as the raw error.
      if (options?.keySource === "byok") {
        if (classification.kind === "auth") {
          throw new KeyInvalidError(classification.status ?? 401);
        }
        throw new Error(normalizeAnthropicKeyError(error));
      }
      throw error;
    }
  }

  // The loop either returns on success or throws on a terminal failure; this is
  // unreachable but satisfies the type checker.
  throw new Error("sendPrompt: exhausted retries without a terminal outcome");
}
