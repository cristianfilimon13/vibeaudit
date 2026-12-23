import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const computeCostMock = vi.hoisted(() => vi.fn());
const openAIConstructorMock = vi.hoisted(() => vi.fn());
const openAICreateMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: computeCostMock,
  // The price after a paid call, delegated to the compute stub.
  priceOpenRouterCall: async (model: string, input: number, output: number) => ({
    costUsd: Number(String(await computeCostMock(model, input, output))),
    pricingFallback: false,
  }),
}));

vi.mock("openai", () => ({
  default: vi.fn(function OpenAIMock(this: { chat: { completions: { create: typeof openAICreateMock } } }) {
    openAIConstructorMock();
    this.chat = { completions: { create: openAICreateMock } };
  }),
}));

import { sendOpenRouterCompletion, sendPromptViaOpenRouter } from "@/lib/audit/openrouter-client";
import {
  OpenRouterLoopError,
  runOpenRouterToolLoop,
  type OpenRouterChatCompletionsClient,
  type OpenRouterLoopResult,
} from "@/lib/audit/openrouter-loop";
import { toOpenAITools } from "@/lib/audit/openrouter-tools";
import { auditToolDefinitions, auditToolExecutors } from "@/lib/audit/tools";

describe("runOpenRouterToolLoop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    computeCostMock.mockResolvedValue({ toString: () => "0.123" });
  });

  it("executes a tool-call turn, feeds the tool result back, and returns the final report", async () => {
    const repoPath = await mkdtemp(join(tmpdir(), "vibeaudit-openrouter-"));
    onTestFinished(() => rm(repoPath, { recursive: true, force: true }));
    await writeFile(join(repoPath, "package.json"), "{\"name\":\"demo\"}");

    const create = vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockResolvedValueOnce({
        model: "mimo/mimo-v2.5-pro",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tool-1",
                  type: "function",
                  function: {
                    name: "Read",
                    arguments: JSON.stringify({ path: "package.json" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      } as never)
      .mockResolvedValueOnce({
        model: "mimo/mimo-v2.5-pro",
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: "done" },
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 3 },
      } as never);

    const result = await runOpenRouterToolLoop(
      { create } as OpenRouterChatCompletionsClient,
      "system",
      "user",
      {
        repoPath,
        model: "mimo/mimo-v2.5-pro",
      }
    );

    expect(result.content).toBe("done");
    expect(result.turnCount).toBe(2);
    expect(result.tokensUsed).toBe(20);
    expect(result.toolCalls).toMatchObject([{ toolName: "Read", success: true }]);
    expect(create.mock.calls[1]?.[0].messages.at(-1)).toMatchObject({
      role: "tool",
      tool_call_id: "tool-1",
    });
  });

  it("returns a degraded result when max turns are exhausted", async () => {
    const create = vi.fn<OpenRouterChatCompletionsClient["create"]>().mockResolvedValue({
      model: "mimo/mimo-v2.5-pro",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "tool-1",
                type: "function",
                function: { name: "Nope", arguments: "{}" },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    } as never);

    const result = await runOpenRouterToolLoop(
      { create } as OpenRouterChatCompletionsClient,
      "system",
      "user",
      {
        repoPath: ".",
        model: "mimo/mimo-v2.5-pro",
        maxTurns: 1,
      }
    );

    expect(result.exhaustedMaxTurns).toBe(true);
    expect(result.turnCount).toBe(1);
  });

  // Reasoning models (DeepSeek, Grok) can spend their whole per-turn token
  // budget on `message.reasoning` before ever writing `content` — observed
  // live against deepseek/deepseek-v4-pro-0813: 2176/2643 completion tokens
  // (82%) went to reasoning on a *trivial* 6-line snippet. On real audit
  // prompts this exhausts the turn budget entirely: finish_reason "length"
  // with an empty or mid-sentence `content`, which the loop used to accept
  // silently as "the final report".
  it("throws instead of accepting a max_tokens-truncated turn as the final report", async () => {
    const create = vi.fn<OpenRouterChatCompletionsClient["create"]>().mockResolvedValue({
      model: "deepseek/deepseek-v4-pro-0813",
      choices: [
        {
          finish_reason: "length",
          message: {
            role: "assistant",
            content: "Let me verify a few remaining areas before finalizing the report.",
          },
        },
      ],
      usage: { prompt_tokens: 900000, completion_tokens: 8192 },
    } as never);

    await expect(
      runOpenRouterToolLoop(
        { create } as OpenRouterChatCompletionsClient,
        "system",
        "user",
        { repoPath: ".", model: "deepseek/deepseek-v4-pro-0813" }
      )
    ).rejects.toThrow(OpenRouterLoopError);
  });

  it("throws instead of accepting an empty, no-tool-call turn as the final report", async () => {
    const create = vi.fn<OpenRouterChatCompletionsClient["create"]>().mockResolvedValue({
      model: "deepseek/deepseek-v4-pro-0813",
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: "" },
        },
      ],
      usage: { prompt_tokens: 1_300_000, completion_tokens: 20_000 },
    } as never);

    await expect(
      runOpenRouterToolLoop(
        { create } as OpenRouterChatCompletionsClient,
        "system",
        "user",
        { repoPath: ".", model: "deepseek/deepseek-v4-pro-0813" }
      )
    ).rejects.toThrow(OpenRouterLoopError);
  });

  it("requests a larger completion budget so reasoning has room alongside content", async () => {
    const create = vi.fn<OpenRouterChatCompletionsClient["create"]>().mockResolvedValue({
      model: "mimo/mimo-v2.5-pro",
      choices: [
        { finish_reason: "stop", message: { role: "assistant", content: "done" } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    } as never);

    await runOpenRouterToolLoop(
      { create } as OpenRouterChatCompletionsClient,
      "system",
      "user",
      { repoPath: ".", model: "mimo/mimo-v2.5-pro" }
    );

    expect(create.mock.calls[0]?.[0].max_tokens).toBeGreaterThan(8192);
  });

  // Verified live against deepseek/deepseek-v4-pro-0813: "low" effort halved
  // both reasoning tokens (2176 → 1123) and cost ($0.0107 → $0.0057) on the
  // same prompt, with no drop in report quality — and against a non-reasoning
  // model (openai/gpt-5.6-luna) the param is silently ignored, no error. Safe
  // to send on every OpenRouter call regardless of whether the model reasons.
  it("caps reasoning effort so it can't crowd out the actual report", async () => {
    const create = vi.fn<OpenRouterChatCompletionsClient["create"]>().mockResolvedValue({
      model: "deepseek/deepseek-v4-pro-0813",
      choices: [
        { finish_reason: "stop", message: { role: "assistant", content: "done" } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    } as never);

    await runOpenRouterToolLoop(
      { create } as OpenRouterChatCompletionsClient,
      "system",
      "user",
      { repoPath: ".", model: "deepseek/deepseek-v4-pro-0813" }
    );

    expect(create.mock.calls[0]?.[0]).toMatchObject({
      reasoning: { effort: "low" },
    });
  });

  it("stops between turns when aborted", async () => {
    const controller = new AbortController();
    const create = vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockImplementationOnce(async () => {
        controller.abort("stop");
        return {
          model: "mimo/mimo-v2.5-pro",
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tool-1",
                    type: "function",
                    function: { name: "Nope", arguments: "{}" },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        } as never;
      })
      .mockImplementationOnce(async () => {
        throw new Error("should not be called");
      });

    const promise = runOpenRouterToolLoop(
      { create } as OpenRouterChatCompletionsClient,
      "system",
      "user",
      {
        repoPath: ".",
        model: "mimo/mimo-v2.5-pro",
        signal: controller.signal,
        maxTurns: 3,
      }
    );

    await expect(promise).rejects.toBeInstanceOf(OpenRouterLoopError);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("sendPromptViaOpenRouter computes cost from summed usage", async () => {
    const create = vi.fn<OpenRouterChatCompletionsClient["create"]>().mockResolvedValue({
      model: "mimo/mimo-v2.5-pro:resolved",
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: "final report" },
        },
      ],
      usage: { prompt_tokens: 11, completion_tokens: 7 },
    } as never);

    const response = await sendPromptViaOpenRouter("system", "user", ".", {
      model: "mimo/mimo-v2.5-pro",
      client: { create },
    });

    expect(response.content).toBe("final report");
    expect(response.inputTokens).toBe(11);
    expect(response.outputTokens).toBe(7);
    expect(response.tokensUsed).toBe(18);
    expect(response.costUsd).toBe(0.123);
    expect(computeCostMock).toHaveBeenCalledWith("mimo/mimo-v2.5-pro:resolved", 11, 7);
  });

  it("sendOpenRouterCompletion omits tools and returns usage", async () => {
    openAICreateMock.mockResolvedValue({
      model: "mimo/mimo-v2.5-pro:resolved",
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: "quality json" },
        },
      ],
      usage: { prompt_tokens: 4, completion_tokens: 6 },
    });

    const response = await sendOpenRouterCompletion("system", "user", {
      model: "mimo/mimo-v2.5-pro",
    });

    expect(openAICreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "mimo/mimo-v2.5-pro",
        messages: [
          { role: "system", content: "system" },
          { role: "user", content: "user" },
        ],
      }),
      expect.any(Object)
    );
    expect(openAICreateMock.mock.calls[0]?.[0]).not.toHaveProperty("tools");
    expect(response.content).toBe("quality json");
    expect(response.tokensUsed).toBe(10);
    expect(computeCostMock).toHaveBeenCalledWith("mimo/mimo-v2.5-pro:resolved", 4, 6);
    expect(openAIConstructorMock).toHaveBeenCalledTimes(1);
  });
});

// The runner refuses an answer that the model did not end (ADR-47).
describe("runOpenRouterToolLoop: how the answer ended", () => {
  const TOOL_CALL = { id: "tool-1", type: "function", function: { name: "Nope", arguments: "{}" } };

  const turn = (finishReason: string | null | undefined, content: string | null, toolCalls?: unknown[]) =>
    ({
      model: "mimo/mimo-v2.5-pro",
      choices: [
        {
          finish_reason: finishReason,
          message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }) as never;
  const toolTurn = (content: string | null = null) => turn("tool_calls", content, [TOOL_CALL]);

  function run(turns: never[], maxTurns = 5) {
    const create = vi.fn<OpenRouterChatCompletionsClient["create"]>();
    for (const reply of turns) create.mockResolvedValueOnce(reply);
    return runOpenRouterToolLoop({ create }, "system", "user", {
      repoPath: ".",
      model: "mimo/mimo-v2.5-pro",
      maxTurns,
    });
  }

  it.each<[string | null | undefined, OpenRouterLoopResult["completion"]]>([
    ["stop", { state: "complete" }],
    ["content_filter", { state: "interrupted", reason: "refusal" }],
    ["error", { state: "interrupted", reason: "process_error" }],
    // The model asks for tools, but the turn holds no call to run.
    ["tool_calls", { state: "interrupted", reason: "not_final" }],
    ["function_call", { state: "interrupted", reason: "not_final" }],
    ["a_new_reason", { state: "unknown" }],
    [null, { state: "unknown" }],
    [undefined, { state: "unknown" }],
  ])("reports the finish reason %s of a last turn with text", async (finishReason, completion) => {
    const result = await run([toolTurn(), turn(finishReason, "report")]);

    expect(result).toMatchObject({ content: "report", turnCount: 2, completion });
  });

  it.each<[string, string, OpenRouterLoopResult["completion"]]>([
    ["cannot prove the end", "stop", { state: "unknown" }],
    ["keeps its own refusal", "content_filter", { state: "interrupted", reason: "refusal" }],
    ["keeps its own error", "error", { state: "interrupted", reason: "process_error" }],
    ["keeps its request for tools", "tool_calls", { state: "interrupted", reason: "not_final" }],
  ])("an empty last turn after an earlier text %s", async (_label, finishReason, completion) => {
    const result = await run([toolTurn("fragment"), turn(finishReason, "")]);

    expect(result).toMatchObject({ content: "fragment", completion });
  });

  it.each([["with an earlier text", "fragment"], ["with no text", null]])(
    "reports the turn limit %s",
    async (_label, content) => {
      const result = await run([toolTurn(content)], 1);

      expect(result).toMatchObject({
        exhaustedMaxTurns: true,
        completion: { state: "interrupted", reason: "max_turns" },
      });
    }
  );

  it.each<[string, never[]]>([
    ["the token limit", [toolTurn("fragment"), turn("length", "cut")]],
    ["no text in any turn", [toolTurn(), turn("stop", "")]],
  ])("still throws on %s, with no end signal on the partial result", async (_label, turns) => {
    const error = await run(turns).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OpenRouterLoopError);
    expect((error as OpenRouterLoopError).partialResult).toMatchObject({ turnCount: 2 });
    expect((error as OpenRouterLoopError).partialResult).not.toHaveProperty("completion");
  });
});

describe("runOpenRouterToolLoop: graph store in the tool context", () => {
  const GRAPH_DB_PATH = "/clones/graphs/project-1/graph.sqlite";
  let queryGraphSpy: ReturnType<typeof vi.spyOn<typeof auditToolExecutors, "query_graph">>;

  const graphToolTurns = () =>
    vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockResolvedValueOnce({
        model: "mimo/mimo-v2.5-pro",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tool-graph",
                  type: "function",
                  function: {
                    name: "query_graph",
                    arguments: JSON.stringify({
                      action: "find_by_name",
                      args: { name_pattern: "login" },
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      } as never)
      .mockResolvedValueOnce({
        model: "mimo/mimo-v2.5-pro",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    computeCostMock.mockResolvedValue({ toString: () => "0" });
    queryGraphSpy = vi
      .spyOn(auditToolExecutors, "query_graph")
      .mockResolvedValue("## query_graph(find_by_name) — 0 row(s)");
  });

  afterEach(() => {
    queryGraphSpy.mockRestore();
  });

  it("passes graphDbPath to the executor context", async () => {
    await runOpenRouterToolLoop(
      { create: graphToolTurns() } as OpenRouterChatCompletionsClient,
      "system",
      "user",
      { repoPath: "/repo", model: "mimo/mimo-v2.5-pro", graphDbPath: GRAPH_DB_PATH }
    );

    expect(queryGraphSpy).toHaveBeenCalledOnce();
    expect(queryGraphSpy.mock.calls[0][1]).toEqual({
      repoPath: "/repo",
      graphDbPath: GRAPH_DB_PATH,
    });
  });

  it("passes graphDbPath: null when the option is missing", async () => {
    await runOpenRouterToolLoop(
      { create: graphToolTurns() } as OpenRouterChatCompletionsClient,
      "system",
      "user",
      {
        repoPath: "/repo",
        model: "mimo/mimo-v2.5-pro",
        // The default list has no query_graph without a graph, so offer it here.
        tools: toOpenAITools(auditToolDefinitions) as ChatCompletionTool[],
      }
    );

    expect(queryGraphSpy.mock.calls[0][1]).toEqual({ repoPath: "/repo", graphDbPath: null });
  });

  it("sendPromptViaOpenRouter threads graphDbPath into the loop", async () => {
    await sendPromptViaOpenRouter("system", "user", "/repo", {
      model: "mimo/mimo-v2.5-pro",
      client: { create: graphToolTurns() },
      graphDbPath: GRAPH_DB_PATH,
    });

    expect(queryGraphSpy.mock.calls[0][1]).toEqual({
      repoPath: "/repo",
      graphDbPath: GRAPH_DB_PATH,
    });
  });
});

describe("runOpenRouterToolLoop: tool calls of one turn", () => {
  const GRAPH_DB_PATH = "/clones/graphs/project-1/graph.sqlite";

  const toolCall = (id: string, name: string, args: unknown) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });

  const replyWithToolTurn = (toolCalls: unknown[]) =>
    vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockResolvedValueOnce({
        model: "mimo/mimo-v2.5-pro",
        choices: [
          {
            finish_reason: "tool_calls",
            message: { role: "assistant", content: null, tool_calls: toolCalls },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      } as never)
      .mockResolvedValueOnce({
        model: "mimo/mimo-v2.5-pro",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      } as never);

  type CreateMock = ReturnType<typeof replyWithToolTurn>;

  const toolMessages = (create: CreateMock) =>
    (create.mock.calls[1]?.[0].messages ?? []).filter((message) => message.role === "tool");

  const offeredNames = (create: CreateMock) =>
    (create.mock.calls[0]?.[0].tools ?? []).map((tool) =>
      tool.type === "function" ? tool.function.name : tool.type
    );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["abort", "timeout"])("stops queued calls on %s during the last turn", async (kind) => {
    const stop = new AbortController();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const read = vi.spyOn(auditToolExecutors, "Read").mockImplementation(async (input) => {
      const { index } = input as { index: number };
      // The first call finishes after the deadline. Three siblings are still
      // in flight when the dispatcher tries to start the next call.
      if (index === 0) await Promise.resolve();
      else await new Promise((resolve) => setTimeout(resolve, 10));
      if (kind === "abort") stop.abort();
      else now.mockReturnValue(1100);
      if (index === 3) throw new Error("late read failed");
      return "ok";
    });
    const calls = Array.from({ length: 16 }, (_, index) => toolCall(String(index), "Read", { index }));
    const create = replyWithToolTurn(calls);
    const outcome = runOpenRouterToolLoop({ create }, "system", "user", {
      repoPath: "/repo", model: "test", signal: stop.signal, maxTurns: 1, timeoutGlobalMs: 100,
    });
    await expect(outcome).rejects.toThrow(kind === "abort" ? /aborted/ : /global timeout/);
    expect(read).toHaveBeenCalledTimes(4);
    await expect(outcome).rejects.toMatchObject({
      partialResult: {
        toolCalls: [{ success: true }, { success: true }, { success: true }, { success: false }],
      },
    });
  });

  it("runs 16 of 40 calls, at most 4 at a time, and answers every call in request order", async () => {
    let active = 0;
    let maxActive = 0;
    const read = vi.spyOn(auditToolExecutors, "Read").mockImplementation(async (input) => {
      const { index } = input as { index: number };
      active += 1;
      maxActive = Math.max(maxActive, active);
      // Later calls finish first, so the completion order is not the request order.
      await new Promise((resolve) => setTimeout(resolve, 40 - index));
      active -= 1;
      return `output ${index}`;
    });
    const ids = Array.from({ length: 40 }, (_, index) => `tool-${index}`);
    const create = replyWithToolTurn(ids.map((id, index) => toolCall(id, "Read", { index })));

    const result = await runOpenRouterToolLoop({ create }, "system", "user", {
      repoPath: "/repo",
      model: "mimo/mimo-v2.5-pro",
    });

    expect(read).toHaveBeenCalledTimes(16);
    expect(maxActive).toBe(4);
    expect(toolMessages(create)).toEqual(
      ids.map((id, index) => ({
        role: "tool",
        tool_call_id: id,
        content: index < 16 ? `output ${index}` : "too many tool calls in one turn",
      }))
    );
    expect(result.toolCalls).toHaveLength(40);
    const failed = result.toolCalls.filter((call) => !call.success);
    expect(failed).toHaveLength(24);
    expect(new Set(failed.map((call) => call.errorMessage))).toEqual(
      new Set(["too many tool calls in one turn"])
    );
    expect(result.content).toBe("done");
  });

  it("answers the other calls when one executor throws", async () => {
    vi.spyOn(auditToolExecutors, "Read").mockImplementation(async (input) => {
      const { index } = input as { index: number };
      if (index === 1) throw new Error("File not found");
      return `output ${index}`;
    });
    const create = replyWithToolTurn(
      Array.from({ length: 6 }, (_, index) => toolCall(`tool-${index}`, "Read", { index }))
    );

    await runOpenRouterToolLoop({ create }, "system", "user", {
      repoPath: "/repo",
      model: "mimo/mimo-v2.5-pro",
    });

    expect(toolMessages(create).map((message) => message.content)).toEqual([
      "output 0",
      "File not found",
      "output 2",
      "output 3",
      "output 4",
      "output 5",
    ]);
  });

  it("does not offer query_graph without a graph, and refuses a call to it", async () => {
    const queryGraph = vi.spyOn(auditToolExecutors, "query_graph").mockResolvedValue("rows");
    const create = replyWithToolTurn([
      toolCall("tool-graph", "query_graph", { action: "bridges" }),
    ]);

    const result = await runOpenRouterToolLoop({ create }, "system", "user", {
      repoPath: "/repo",
      model: "mimo/mimo-v2.5-pro",
      graphDbPath: null,
    });

    expect(offeredNames(create)).toEqual(["Read", "Grep", "Glob", "LS"]);
    expect(queryGraph).not.toHaveBeenCalled();
    expect(toolMessages(create)).toEqual([
      {
        role: "tool",
        tool_call_id: "tool-graph",
        content: "Tool 'query_graph' was not offered",
      },
    ]);
    expect(result.toolCalls).toMatchObject([
      {
        toolName: "query_graph",
        success: false,
        errorMessage: "Tool 'query_graph' was not offered",
      },
    ]);
  });

  it("refuses query_graph when an explicit tool list leaves it out", async () => {
    const queryGraph = vi.spyOn(auditToolExecutors, "query_graph").mockResolvedValue("rows");
    const create = replyWithToolTurn([
      toolCall("tool-graph", "query_graph", { action: "bridges" }),
    ]);

    await runOpenRouterToolLoop({ create }, "system", "user", {
      repoPath: "/repo",
      model: "mimo/mimo-v2.5-pro",
      graphDbPath: GRAPH_DB_PATH,
      tools: toOpenAITools(
        auditToolDefinitions.filter((tool) => tool.name !== "query_graph")
      ) as ChatCompletionTool[],
    });

    expect(queryGraph).not.toHaveBeenCalled();
    expect(toolMessages(create)[0]?.content).toBe("Tool 'query_graph' was not offered");
  });

  it("offers query_graph when the run has a graph", async () => {
    vi.spyOn(auditToolExecutors, "query_graph").mockResolvedValue("rows");
    const create = replyWithToolTurn([
      toolCall("tool-graph", "query_graph", { action: "bridges" }),
    ]);

    await runOpenRouterToolLoop({ create }, "system", "user", {
      repoPath: "/repo",
      model: "mimo/mimo-v2.5-pro",
      graphDbPath: GRAPH_DB_PATH,
    });

    expect(offeredNames(create)).toEqual(["Read", "Grep", "Glob", "LS", "query_graph"]);
    expect(toolMessages(create)[0]?.content).toBe("rows");
  });
});
