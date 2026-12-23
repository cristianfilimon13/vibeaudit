import OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
} from "openai/resources/chat/completions";

import type { ClaudeResponse } from "@/lib/audit/claude-client";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { priceOpenRouterCall, type OpenRouterCallPrice } from "@/lib/audit/openrouter-pricing";
import {
  runOpenRouterToolLoop,
  type OpenRouterChatCompletionsClient,
} from "@/lib/audit/openrouter-loop";
import { validateEnv } from "@/lib/env";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

let client: OpenAI | null = null;

function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey: validateEnv().OPENROUTER_API_KEY,
      baseURL: OPENROUTER_BASE_URL,
      maxRetries: 0,
    });
  }

  return client;
}

function getDefaultModel(): string {
  return defaultOpenRouterModelId();
}

function extractCompletionText(response: ChatCompletion): string {
  const message = response.choices[0]?.message;
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return "";
}

// The call is already paid, so its price never throws: a model with no
// OpenRouter price gets the conservative price, and the response says so.
function withResponseCost(
  response: Omit<ClaudeResponse, "costUsd" | "pricingFallback">,
  price: OpenRouterCallPrice
): ClaudeResponse {
  return {
    ...response,
    costUsd: price.costUsd,
    ...(price.pricingFallback ? { pricingFallback: true } : {}),
  };
}

export async function sendPromptViaOpenRouter(
  systemPrompt: string,
  userContent: string,
  repoPath: string,
  options?: {
    model?: string;
    maxTurns?: number;
    timeoutPerTurnMs?: number;
    timeoutGlobalMs?: number;
    signal?: AbortSignal;
    client?: OpenRouterChatCompletionsClient;
    graphDbPath?: string | null;
  }
): Promise<ClaudeResponse> {
  const model = options?.model ?? getDefaultModel();
  const start = Date.now();
  const openRouterClient =
    options?.client ?? (getClient().chat.completions as OpenRouterChatCompletionsClient);
  const result = await runOpenRouterToolLoop(openRouterClient, systemPrompt, userContent, {
    repoPath,
    graphDbPath: options?.graphDbPath ?? null,
    model,
    maxTurns: options?.maxTurns,
    timeoutPerTurnMs: options?.timeoutPerTurnMs,
    timeoutGlobalMs: options?.timeoutGlobalMs,
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  const billedModel = result.model ?? model;
  const price = await priceOpenRouterCall(
    billedModel,
    result.inputTokens,
    result.outputTokens
  );

  return withResponseCost(
    {
      content: result.content,
      tokensUsed: result.tokensUsed,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
      durationMs: Date.now() - start,
      turnCount: result.turnCount,
      exhaustedMaxTurns: result.exhaustedMaxTurns,
      completion: result.completion,
    },
    price
  );
}

export async function sendOpenRouterCompletion(
  systemPrompt: string,
  userPrompt: string,
  options?: {
    model?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    temperature?: number;
    client?: OpenRouterChatCompletionsClient;
  }
): Promise<ClaudeResponse> {
  const model = options?.model ?? getDefaultModel();
  const start = Date.now();
  const openRouterClient =
    options?.client ?? (getClient().chat.completions as OpenRouterChatCompletionsClient);
  const response = await openRouterClient.create(
    {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 8192,
      ...(options?.temperature !== undefined && {
        temperature: options.temperature,
      }),
    } satisfies ChatCompletionCreateParamsNonStreaming,
    {
      timeout: options?.timeoutMs ?? 300_000,
      ...(options?.signal ? { signal: options.signal } : {}),
    }
  );

  const inputTokens = response.usage?.prompt_tokens ?? 0;
  const outputTokens = response.usage?.completion_tokens ?? 0;
  const billedModel = response.model ?? model;
  const price = await priceOpenRouterCall(billedModel, inputTokens, outputTokens);

  return withResponseCost(
    {
      content: extractCompletionText(response),
      tokensUsed: inputTokens + outputTokens,
      inputTokens,
      outputTokens,
      model: billedModel,
      durationMs: Date.now() - start,
    },
    price
  );
}
