// Homegrown Anthropic Messages-API loop. NOT the official Claude Agent SDK.
// Super-admin only — do not use for new work.
import Anthropic from "@anthropic-ai/sdk";
import type {
  CacheControlEphemeral,
  ContentBlock,
  MessageParam,
  TextBlock,
  TextBlockParam,
  Tool,
  ToolResultBlockParam,
  ToolUseBlock,
} from "@anthropic-ai/sdk/resources/messages/messages";
import { classifyStopReason, endOfAnswer, type AnswerCompletion } from "@/lib/audit/answer-integrity";
import {
  classifyAnthropicError,
  KeyInvalidError,
  normalizeAnthropicKeyError,
} from "@/lib/audit/anthropic-key";
import { getAuditModel } from "@/lib/audit/models";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import {
  auditToolDefinitions,
  auditToolExecutors,
  isAuditToolName,
  type ToolExecutionContext,
} from "./tools";
import { runBoundedToolCalls, TOO_MANY_TOOL_CALLS_MESSAGE } from "./tools/dispatch";
import { TelemetryAccumulator, type ToolCallTelemetry } from "./telemetry";

// Module-scope const, so read process.env directly rather than calling
// validateEnv() at import time. Declared + validated in env.ts (AUDIT_SDK_CONCURRENCY).
const MAX_CONCURRENT_SDK_REQUESTS = Number(process.env.AUDIT_SDK_CONCURRENCY ?? 8);

let defaultClient: Anthropic | null = null;
let activeSdkRequests = 0;
const sdkQueue: Array<() => void> = [];

export interface SdkLoopOptions {
  repoPath: string;
  /** The project's graph store for `query_graph`; missing or `null` means no graph. */
  graphDbPath?: string | null;
  apiKey?: string;
  keySource?: "managed" | "byok";
  model?: string;
  maxTurns?: number;
  timeoutPerTurnMs?: number;
  timeoutGlobalMs?: number;
  tools?: Tool[];
  /**
   * Shared phase AbortController signal. When a sibling domain
   * hits a fatal error (e.g. a BYOK key rejection) the runner aborts; the loop
   * checks this between turns and bails so it stops issuing further turns on a
   * key that will keep failing. In-flight SDK turns can't be canceled, but the
   * loop won't start a new one once aborted.
   */
  signal?: AbortSignal;
}

export interface SdkLoopResult {
  content: string;
  tokensUsed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  model: string;
  durationMs: number;
  turnCount: number;
  toolCalls: ToolCallTelemetry[];
  exhaustedMaxTurns: boolean;
  /** How the model ended the answer. A partial result on an error has none. */
  completion?: AnswerCompletion;
}

export class SdkLoopError extends Error {
  constructor(
    message: string,
    readonly partialResult: SdkLoopResult | null,
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = "SdkLoopError";
    this.cause = options?.cause;
  }
}

function getClient(apiKey?: string): Anthropic {
  if (apiKey) return new Anthropic({ apiKey });
  if (!defaultClient) {
    defaultClient = new Anthropic({ apiKey: validateEnv().ANTHROPIC_API_KEY });
  }
  return defaultClient;
}

async function withSdkSemaphore<T>(fn: () => Promise<T>): Promise<T> {
  while (activeSdkRequests >= MAX_CONCURRENT_SDK_REQUESTS) {
    await new Promise<void>((resolve) => sdkQueue.push(resolve));
  }
  activeSdkRequests += 1;
  try {
    return await fn();
  } finally {
    activeSdkRequests -= 1;
    sdkQueue.shift()?.();
  }
}

export function withConversationCacheMarker(messages: MessageParam[]): MessageParam[] {
  if (messages.length === 0) return messages;

  const lastIndex = messages.length - 1;
  const lastMessage = messages[lastIndex];
  if (lastMessage.role !== "user") return messages;

  const normalizedContent =
    typeof lastMessage.content === "string"
      ? ([{ type: "text", text: lastMessage.content }] satisfies TextBlockParam[])
      : lastMessage.content;

  if (normalizedContent.length === 0) return messages;

  const lastBlockIndex = normalizedContent.length - 1;
  const lastBlock = normalizedContent[lastBlockIndex];
  const markedBlock = {
    ...lastBlock,
    cache_control: { type: "ephemeral" as const } satisfies CacheControlEphemeral,
  } as (typeof normalizedContent)[number];

  const markedMessage: MessageParam = {
    ...lastMessage,
    content: [
      ...normalizedContent.slice(0, lastBlockIndex),
      markedBlock,
    ],
  };

  return [...messages.slice(0, lastIndex), markedMessage];
}

export async function runSdkToolLoop(
  systemPrompt: string,
  userContent: string | TextBlockParam[],
  options: SdkLoopOptions
): Promise<SdkLoopResult> {
  const claude = getClient(options.apiKey);
  const start = Date.now();
  const accumulator = new TelemetryAccumulator();
  const model = options.model ?? getAuditModel();
  const maxTurns = options.maxTurns ?? 60;
  const timeoutPerTurnMs = options.timeoutPerTurnMs ?? 300_000;
  const timeoutGlobalMs = options.timeoutGlobalMs ?? 5_400_000;
  const globalDeadline = start + timeoutGlobalMs;
  const tools = options.tools ?? auditToolDefinitions;
  const messages: MessageParam[] = [
    {
      role: "user",
      content: userContent,
    },
  ];
  let turnCount = 0;
  let lastText = "";

  function checkActive() {
    if (options.signal?.aborted) {
      throw new SdkLoopError(
        "Claude SDK loop aborted (sibling domain failed)",
        buildLoopResult({
          content: lastText,
          model,
          startedAt: start,
          turnCount,
          accumulator,
          exhaustedMaxTurns: false,
        }),
        { cause: options.signal.reason }
      );
    }
    if (Date.now() >= globalDeadline) {
      throw new SdkLoopError(
        `Claude SDK global timeout after ${timeoutGlobalMs}ms`,
        buildLoopResult({
          content: lastText,
          model,
          startedAt: start,
          turnCount,
          accumulator,
          exhaustedMaxTurns: false,
        })
      );
    }
  }

  while (turnCount < maxTurns) {
    checkActive();
    const response = await createMessageWithRetry(
      () =>
        withSdkSemaphore(() =>
          claude.messages.create(
            {
              model,
              max_tokens: 8192,
              system: [
                {
                  type: "text",
                  text: systemPrompt,
                  cache_control: { type: "ephemeral" },
                },
              ],
              tools,
              messages: withConversationCacheMarker(messages),
            },
            {
              timeout: timeoutPerTurnMs,
              ...(options.signal ? { signal: options.signal } : {}),
            }
          )
        ),
      options.keySource,
      () =>
        buildLoopResult({
          content: lastText,
          model,
          startedAt: start,
          turnCount,
          accumulator,
          exhaustedMaxTurns: false,
        })
    );

    turnCount += 1;
    accumulator.recordUsage(response.usage);
    const turnText = extractText(response.content);
    lastText = turnText || lastText;

    if (response.stop_reason === "tool_use") {
      messages.push({ role: "assistant", content: response.content });
      const toolResults = await runToolUses(
        response.content,
        { repoPath: options.repoPath, graphDbPath: options.graphDbPath ?? null },
        tools,
        accumulator,
        checkActive
      );
      messages.push({ role: "user", content: toolResults });
      continue;
    }

    return {
      ...buildLoopResult({
        content: lastText,
        model: response.model ?? model,
        startedAt: start,
        turnCount,
        accumulator,
        exhaustedMaxTurns: false,
      }),
      content: lastText,
      completion: completionOf(turnText, lastText, response.stop_reason),
    };
  }

  return {
    ...buildLoopResult({
      content:
        lastText ||
        "# Audit Failed\n\nError: max_turns_exhausted before a final report was produced",
      model,
      startedAt: start,
      turnCount,
      accumulator,
      exhaustedMaxTurns: true,
    }),
    completion: { state: "interrupted", reason: "max_turns" },
  };
}

/**
 * How the last turn ended the answer. The model can end with an empty turn after
 * its tool results. The text then comes from an earlier turn, so the stop reason
 * does not prove that this text is complete.
 */
function completionOf(
  turnText: string,
  lastText: string,
  stopReason: string | null | undefined
): AnswerCompletion {
  const end = classifyStopReason(stopReason);
  return endOfAnswer(lastText, end.state === "complete" && !turnText ? { state: "unknown" } : end);
}

async function runToolUses(
  content: ContentBlock[],
  context: ToolExecutionContext,
  tools: Tool[],
  accumulator: TelemetryAccumulator,
  checkActive: () => void
): Promise<ToolResultBlockParam[]> {
  const uses = content.filter((block): block is ToolUseBlock => block.type === "tool_use");
  const offeredNames = new Set(tools.map((tool) => tool.name));

  function fail(block: ToolUseBlock, message: string, startedAt: number): ToolResultBlockParam {
    accumulator.recordToolCall({
      toolName: block.name,
      args: block.input,
      latencyMs: Date.now() - startedAt,
      success: false,
      errorMessage: message,
    });
    return {
      type: "tool_result",
      tool_use_id: block.id,
      content: message,
      is_error: true,
    };
  }

  return runBoundedToolCalls<ToolUseBlock, ToolResultBlockParam>(
    uses,
    async (block) => {
      const startedAt = Date.now();
      if (!offeredNames.has(block.name)) {
        return fail(block, `Tool '${block.name}' was not offered`, startedAt);
      }
      if (!isAuditToolName(block.name)) {
        return fail(block, `Unknown tool '${block.name}'`, startedAt);
      }

      try {
        const output = await auditToolExecutors[block.name](block.input, context);
        accumulator.recordToolCall({
          toolName: block.name,
          args: block.input,
          latencyMs: Date.now() - startedAt,
          success: true,
        });
        return {
          type: "tool_result",
          tool_use_id: block.id,
          content: output,
        };
      } catch (error) {
        return fail(block, error instanceof Error ? error.message : String(error), startedAt);
      }
    },
    (block) => fail(block, TOO_MANY_TOOL_CALLS_MESSAGE, Date.now()),
    checkActive
  );
}

function extractText(content: ContentBlock[]): string {
  return content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

async function createMessageWithRetry<T>(
  fn: () => Promise<T>,
  keySource: "managed" | "byok" | undefined,
  getPartialResult: () => SdkLoopResult
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const { retryable, status } = classifyAnthropicError(error);
      if (!retryable || attempt === 2) break;
      const delayMs = 1_000 * 2 ** attempt + Math.floor(Math.random() * 250);
      log.warn("[ClaudeSDK] Retrying messages.create", {
        attempt: attempt + 1,
        delayMs,
        status,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  if (keySource === "byok") {
    // A BYOK auth failure is the typed KeyInvalid signal, same
    // as the claude_api path in claude-client.ts — so the runner flips the key
    // status + FAILs the run uniformly across both Anthropic engines. Non-auth
    // BYOK failures (quota, exhausted retries) stay a normalized SdkLoopError.
    // The turns billed before the rejection ride on the error, so the runner
    // records them.
    if (classifyAnthropicError(lastError).kind === "auth") {
      throw new KeyInvalidError(
        classifyAnthropicError(lastError).status ?? 401,
        undefined,
        { partialResult: getPartialResult() }
      );
    }
    throw new SdkLoopError(normalizeAnthropicKeyError(lastError), getPartialResult(), {
      cause: lastError,
    });
  }
  throw new SdkLoopError(
    lastError instanceof Error ? lastError.message : String(lastError),
    getPartialResult(),
    { cause: lastError }
  );
}

function buildLoopResult(params: {
  content: string;
  model: string;
  startedAt: number;
  turnCount: number;
  accumulator: TelemetryAccumulator;
  exhaustedMaxTurns: boolean;
}): SdkLoopResult {
  const summary = params.accumulator.summary();
  return {
    content: params.content,
    tokensUsed: summary.inputTokens + summary.outputTokens,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cacheReadInputTokens: summary.cacheReadInputTokens,
    cacheCreationInputTokens: summary.cacheCreationInputTokens,
    model: params.model,
    durationMs: Date.now() - params.startedAt,
    turnCount: params.turnCount,
    toolCalls: summary.toolCalls,
    exhaustedMaxTurns: params.exhaustedMaxTurns,
  };
}
