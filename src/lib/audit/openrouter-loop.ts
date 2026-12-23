import type {
  ChatCompletion,
  ChatCompletionAssistantMessageParam,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions";

import type { AnswerCompletion } from "@/lib/audit/answer-integrity";
import { capToolOutput } from "@/lib/audit/tools/types";
import {
  auditToolDefinitions,
  auditToolExecutors,
  isAuditToolName,
  type ToolExecutionContext,
} from "@/lib/audit/tools";
import { runBoundedToolCalls, TOO_MANY_TOOL_CALLS_MESSAGE } from "@/lib/audit/tools/dispatch";
import { TelemetryAccumulator, type ToolCallTelemetry } from "@/lib/audit/telemetry";
import { toOpenAITools } from "@/lib/audit/openrouter-tools";

export interface OpenRouterLoopOptions {
  repoPath: string;
  /** The project's graph store for `query_graph`; missing or `null` means no graph. */
  graphDbPath?: string | null;
  model: string;
  maxTurns?: number;
  timeoutPerTurnMs?: number;
  timeoutGlobalMs?: number;
  signal?: AbortSignal;
  tools?: ChatCompletionTool[];
}

// OpenRouter's `reasoning` param isn't part of the OpenAI SDK's own request
// type — it's an OpenRouter extension, silently ignored by models that don't
// support reasoning (verified live against openai/gpt-5.6-luna: no error,
// `reasoning: null` in the response). Safe on every call regardless of model.
type OpenRouterCompletionParams = ChatCompletionCreateParamsNonStreaming & {
  reasoning?: { effort: "low" | "medium" | "high" };
};

export interface OpenRouterLoopResult {
  content: string;
  tokensUsed: number;
  inputTokens: number;
  outputTokens: number;
  model: string;
  durationMs: number;
  turnCount: number;
  toolCalls: ToolCallTelemetry[];
  exhaustedMaxTurns: boolean;
  /** How the model ended the answer. A partial result on an error has none. */
  completion?: AnswerCompletion;
}

export interface OpenRouterChatCompletionsClient {
  create(
    body: OpenRouterCompletionParams,
    options?: { timeout?: number; signal?: AbortSignal }
  ): Promise<ChatCompletion>;
}

export class OpenRouterLoopError extends Error {
  constructor(
    message: string,
    readonly partialResult: OpenRouterLoopResult | null,
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = "OpenRouterLoopError";
    this.cause = options?.cause;
  }
}

function isRetryableOpenRouterError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: number }).status;
  if (status === 429) return true;
  if (typeof status === "number" && status >= 500) return true;

  const name = (error as { name?: string }).name;
  return (
    name === "APIConnectionError" ||
    name === "APIConnectionTimeoutError" ||
    name === "TimeoutError"
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractText(message: ChatCompletion["choices"][number]["message"]): string {
  if (typeof message.content === "string") return message.content.trim();
  return "";
}

/**
 * How the last turn ended the answer. `finish_reason` is a plain string here:
 * the OpenAI type does not list `error`, which OpenRouter documents. An empty
 * last turn leaves the text of an earlier turn, and `stop` does not prove that
 * this text is complete.
 */
function completionOf(turnText: string, finishReason: string | null | undefined): AnswerCompletion {
  switch (finishReason) {
    case "content_filter":
      return { state: "interrupted", reason: "refusal" };
    case "error":
      return { state: "interrupted", reason: "process_error" };
    // The model asked for a tool but sent no call that the loop runs, so it was not done.
    case "tool_calls":
    case "function_call":
      return { state: "interrupted", reason: "not_final" };
    case "stop":
      return { state: turnText ? "complete" : "unknown" };
    default:
      return { state: "unknown" };
  }
}

// Reasoning models (DeepSeek, Grok) return their chain-of-thought in a
// separate `message.reasoning` field, but it draws from the SAME per-turn
// `max_tokens` budget as `message.content` — measured live against
// deepseek/deepseek-v4-pro-0813: 2176/2643 completion tokens (82%) went to
// reasoning on a *trivial* 6-line snippet. Real audit prompts need much more
// headroom than the previous 8192 gave reasoning-heavy models room for both
// thinking and writing the actual report.
const MAX_COMPLETION_TOKENS = 24_576;

function buildLoopResult(params: {
  content: string;
  model: string;
  startedAt: number;
  turnCount: number;
  accumulator: TelemetryAccumulator;
  exhaustedMaxTurns: boolean;
}): OpenRouterLoopResult {
  const summary = params.accumulator.summary();
  return {
    content: params.content,
    tokensUsed: summary.inputTokens + summary.outputTokens,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    model: params.model,
    durationMs: Date.now() - params.startedAt,
    turnCount: params.turnCount,
    toolCalls: summary.toolCalls,
    exhaustedMaxTurns: params.exhaustedMaxTurns,
  };
}

async function createCompletionWithRetry(
  client: OpenRouterChatCompletionsClient,
  body: OpenRouterCompletionParams,
  options: { timeout?: number; signal?: AbortSignal },
  getPartialResult: () => OpenRouterLoopResult
): Promise<ChatCompletion> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (options.signal?.aborted) {
      throw new OpenRouterLoopError(
        "OpenRouter loop aborted",
        getPartialResult(),
        { cause: options.signal.reason }
      );
    }

    try {
      return await client.create(body, options);
    } catch (error) {
      lastError = error;
      if (!isRetryableOpenRouterError(error) || attempt === 2) break;
      const delayMs = 1_000 * 2 ** attempt + Math.floor(Math.random() * 250);
      await sleep(delayMs);
    }
  }

  throw new OpenRouterLoopError(
    lastError instanceof Error ? lastError.message : String(lastError),
    getPartialResult(),
    { cause: lastError }
  );
}

async function runToolCalls(
  toolCalls: ChatCompletionMessageToolCall[],
  context: ToolExecutionContext,
  tools: ChatCompletionTool[],
  accumulator: TelemetryAccumulator,
  checkActive: () => void
): Promise<ChatCompletionToolMessageParam[]> {
  const offeredNames = new Set(
    tools.flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
  );

  function fail(
    toolCall: ChatCompletionMessageToolCall,
    message: string,
    startedAt: number
  ): ChatCompletionToolMessageParam {
    const isFunctionCall = toolCall.type === "function";
    accumulator.recordToolCall({
      toolName: isFunctionCall ? toolCall.function.name : toolCall.type,
      args: isFunctionCall ? toolCall.function.arguments : null,
      latencyMs: Date.now() - startedAt,
      success: false,
      errorMessage: message,
    });
    return { role: "tool", tool_call_id: toolCall.id, content: message };
  }

  return runBoundedToolCalls<ChatCompletionMessageToolCall, ChatCompletionToolMessageParam>(
    toolCalls,
    async (toolCall) => {
      const startedAt = Date.now();
      if (toolCall.type !== "function") {
        return fail(toolCall, `Unsupported tool call type '${toolCall.type}'`, startedAt);
      }

      const toolName = toolCall.function.name;

      if (!offeredNames.has(toolName)) {
        return fail(toolCall, `Tool '${toolName}' was not offered`, startedAt);
      }
      if (!isAuditToolName(toolName)) {
        return fail(toolCall, `Unknown tool '${toolName}'`, startedAt);
      }

      try {
        const parsedArgs = JSON.parse(toolCall.function.arguments || "{}") as unknown;
        const output = capToolOutput(
          await auditToolExecutors[toolName](parsedArgs, context)
        );
        accumulator.recordToolCall({
          toolName,
          args: parsedArgs,
          latencyMs: Date.now() - startedAt,
          success: true,
        });
        return { role: "tool", tool_call_id: toolCall.id, content: output };
      } catch (error) {
        return fail(toolCall, error instanceof Error ? error.message : String(error), startedAt);
      }
    },
    (toolCall) => fail(toolCall, TOO_MANY_TOOL_CALLS_MESSAGE, Date.now()),
    checkActive
  );
}

/** The graph tool is offered only when the run has a graph. */
function defaultTools(graphDbPath: string | null): ChatCompletionTool[] {
  const definitions =
    graphDbPath === null
      ? auditToolDefinitions.filter((tool) => tool.name !== "query_graph")
      : auditToolDefinitions;
  return toOpenAITools(definitions) as ChatCompletionTool[];
}

export async function runOpenRouterToolLoop(
  client: OpenRouterChatCompletionsClient,
  systemPrompt: string,
  userContent: string,
  options: OpenRouterLoopOptions
): Promise<OpenRouterLoopResult> {
  const start = Date.now();
  const accumulator = new TelemetryAccumulator();
  const maxTurns = options.maxTurns ?? 60;
  const timeoutPerTurnMs = options.timeoutPerTurnMs ?? 300_000;
  const timeoutGlobalMs = options.timeoutGlobalMs ?? 600_000;
  const globalDeadline = start + timeoutGlobalMs;
  const graphDbPath = options.graphDbPath ?? null;
  const tools = options.tools ?? defaultTools(graphDbPath);
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userContent },
  ];
  let turnCount = 0;
  let lastText = "";

  function checkActive() {
    if (options.signal?.aborted) {
      throw new OpenRouterLoopError(
        "OpenRouter loop aborted",
        buildLoopResult({
          content: lastText,
          model: options.model,
          startedAt: start,
          turnCount,
          accumulator,
          exhaustedMaxTurns: false,
        }),
        { cause: options.signal.reason }
      );
    }

    if (Date.now() >= globalDeadline) {
      throw new OpenRouterLoopError(
        `OpenRouter global timeout after ${timeoutGlobalMs}ms`,
        buildLoopResult({
          content: lastText,
          model: options.model,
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
    const response = await createCompletionWithRetry(
      client,
      {
        model: options.model,
        messages,
        tools,
        max_tokens: MAX_COMPLETION_TOKENS,
        reasoning: { effort: "low" },
      },
      {
        timeout: timeoutPerTurnMs,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      () =>
        buildLoopResult({
          content: lastText,
          model: options.model,
          startedAt: start,
          turnCount,
          accumulator,
          exhaustedMaxTurns: false,
        })
    );

    turnCount += 1;
    accumulator.recordUsage({
      input_tokens: response.usage?.prompt_tokens ?? 0,
      output_tokens: response.usage?.completion_tokens ?? 0,
    });

    const choice = response.choices[0];
    const message = choice?.message;
    if (!message) {
      throw new OpenRouterLoopError(
        "OpenRouter returned no choices",
        buildLoopResult({
          content: lastText,
          model: options.model,
          startedAt: start,
          turnCount,
          accumulator,
          exhaustedMaxTurns: false,
        })
      );
    }

    const turnText = extractText(message);
    lastText = turnText || lastText;

    if (choice.finish_reason === "tool_calls" && message.tool_calls?.length) {
      messages.push({
        role: "assistant",
        content: message.content,
        tool_calls: message.tool_calls,
      } satisfies ChatCompletionAssistantMessageParam);
      messages.push(
        ...(await runToolCalls(
          message.tool_calls,
          { repoPath: options.repoPath, graphDbPath },
          tools,
          accumulator,
          checkActive
        ))
      );
      continue;
    }

    // Every non-tool-call turn from here on is meant to be the final report.
    // Silently accepting whatever text is in hand — even truncated or blank —
    // is exactly how DeepSeek/Grok domains persisted empty or mid-sentence
    // "reports" as if the audit had succeeded. Fail the turn loudly instead
    // (root-cause fix, not a suppressed edge case): the caller already has a
    // per-domain retry/failure path for this.
    const partialResult = () =>
      buildLoopResult({
        content: lastText,
        model: response.model ?? options.model,
        startedAt: start,
        turnCount,
        accumulator,
        exhaustedMaxTurns: false,
      });

    if (choice.finish_reason === "length") {
      throw new OpenRouterLoopError(
        `OpenRouter turn ${turnCount} was cut off by max_tokens (finish_reason: "length") before producing a complete report — the model likely spent its budget on reasoning`,
        partialResult()
      );
    }

    if (!lastText) {
      throw new OpenRouterLoopError(
        `OpenRouter turn ${turnCount} finished (finish_reason: "${choice.finish_reason}") with no tool calls and no report content`,
        partialResult()
      );
    }

    return {
      ...partialResult(),
      content: lastText,
      completion: completionOf(turnText, choice.finish_reason),
    };
  }

  return {
    ...buildLoopResult({
      content:
        lastText ||
        "# Audit Failed\n\nError: max_turns_exhausted before a final report was produced",
      model: options.model,
      startedAt: start,
      turnCount,
      accumulator,
      exhaustedMaxTurns: true,
    }),
    completion: { state: "interrupted", reason: "max_turns" },
  };
}
