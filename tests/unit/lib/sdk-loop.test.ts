import { mkdtemp, rm, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn());

// Preserve the real Anthropic error classes (classifyAnthropicError narrows via
// `instanceof` in the loop's retry path) while overriding the client so
// messages.create is controllable.
vi.mock("@anthropic-ai/sdk", async (importActual) => {
  const actual = await importActual<typeof import("@anthropic-ai/sdk")>();
  const MockAnthropic = vi.fn(function AnthropicMock() {
    return { messages: { create: mockCreate } };
  });
  for (const name of [
    "AuthenticationError",
    "PermissionDeniedError",
    "RateLimitError",
    "BadRequestError",
    "APIConnectionTimeoutError",
    "APIConnectionError",
    "APIError",
  ] as const) {
    (MockAnthropic as Record<string, unknown>)[name] = (
      actual.default as unknown as Record<string, unknown>
    )[name];
  }
  return { ...actual, default: MockAnthropic };
});

vi.mock("@/lib/logger", () => ({
  log: {
    warn: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

import { sendPromptViaSdk } from "@/lib/audit/claude-sdk-client";
import { runSdkToolLoop, SdkLoopError, type SdkLoopResult } from "@/lib/audit/sdk-loop";
import { auditToolDefinitions, auditToolExecutors } from "@/lib/audit/tools";

describe("runSdkToolLoop", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    process.env = {
      ...originalEnv,
      DATABASE_URL: "postgresql://test@localhost/test",
      AUTH_SECRET: "secret",
    };
  });

  it("returns an end_turn response after one turn", async () => {
    mockCreate.mockResolvedValueOnce({
      model: "claude-sonnet-4-20250514",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "---\ngrade: A\n---" }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });

    const result = await runSdkToolLoop("system", "user", { repoPath: "." });

    expect(result.content).toContain("grade: A");
    expect(result.turnCount).toBe(1);
    expect(result.tokensUsed).toBe(15);
    expect(result.exhaustedMaxTurns).toBe(false);
  });

  it("runs tool_use cycles and records tool telemetry", async () => {
    const repoPath = await mkdtemp(join(tmpdir(), "vibeaudit-loop-"));
    onTestFinished(() => rm(repoPath, { recursive: true, force: true }));
    await writeFile(join(repoPath, "package.json"), "{\"name\":\"demo\"}");
    mockCreate
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "tool-1",
            name: "Read",
            input: { path: "package.json" },
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      })
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "done" }],
        usage: {
          input_tokens: 2,
          output_tokens: 3,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 0,
        },
      });

    const result = await runSdkToolLoop("system", "user", { repoPath });

    expect(result.content).toBe("done");
    expect(result.turnCount).toBe(2);
    expect(result.cacheReadInputTokens).toBe(7);
    expect(result.toolCalls).toMatchObject([{ toolName: "Read", success: true }]);
    expect(mockCreate.mock.calls[1][0].messages.at(-1).content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tool-1",
    });
  });

  it("returns a degraded result when max turns are exhausted", async () => {
    mockCreate.mockResolvedValue({
      model: "claude-sonnet-4-20250514",
      stop_reason: "tool_use",
      content: [
        { type: "tool_use", id: "bad", name: "Nope", input: {} },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    const result = await runSdkToolLoop("system", "user", {
      repoPath: ".",
      maxTurns: 1,
    });

    expect(result.exhaustedMaxTurns).toBe(true);
    expect(result.turnCount).toBe(1);
  });

  it("accepts userContent as TextBlockParam[] with cache_control preserved", async () => {
    mockCreate.mockResolvedValueOnce({
      model: "claude-sonnet-4-20250514",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    await runSdkToolLoop(
      "system",
      [
        { type: "text", text: "graph context", cache_control: { type: "ephemeral" } },
        { type: "text", text: "rest of message" },
      ],
      { repoPath: "." }
    );

    const call = mockCreate.mock.calls[0][0];
    expect(call.messages[0].content).toEqual([
      { type: "text", text: "graph context", cache_control: { type: "ephemeral" } },
      { type: "text", text: "rest of message", cache_control: { type: "ephemeral" } },
    ]);
  });

  it("uses options.tools override when provided", async () => {
    mockCreate.mockResolvedValueOnce({
      model: "claude-sonnet-4-20250514",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    const customTools = [
      {
        name: "OnlyRead",
        description: "",
        input_schema: { type: "object" as const, properties: {} },
      },
    ];

    await runSdkToolLoop("system", "user", { repoPath: ".", tools: customTools as never });

    expect(mockCreate.mock.calls[0][0].tools).toBe(customTools);
  });

  it("throws SdkLoopError with partial usage when a later turn fails", async () => {
    mockCreate
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "bad", name: "Nope", input: {} }],
        usage: { input_tokens: 11, output_tokens: 3 },
      })
      .mockRejectedValueOnce(Object.assign(new Error("rate limit"), { status: 429 }))
      .mockRejectedValueOnce(Object.assign(new Error("rate limit"), { status: 429 }))
      .mockRejectedValueOnce(Object.assign(new Error("rate limit"), { status: 429 }));

    await expect(
      runSdkToolLoop("system", "user", { repoPath: ".", maxTurns: 3 })
    ).rejects.toMatchObject({
      name: "SdkLoopError",
      partialResult: { inputTokens: 11, outputTokens: 3, turnCount: 1 },
    } satisfies Partial<SdkLoopError>);
  });
});

// The runner refuses an answer that the model did not end (ADR-47).
describe("runSdkToolLoop: how the answer ended", () => {
  const turn = (stopReason: string | null | undefined, text = "") => ({
    model: "claude-sonnet-4-20250514",
    stop_reason: stopReason,
    content: text ? [{ type: "text", text }] : [],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const toolTurn = (text = "") => {
    const { content, ...rest } = turn("tool_use", text);
    return { ...rest, content: [...content, { type: "tool_use", id: "tool-1", name: "Nope", input: {} }] };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockReset();
  });

  it.each<[string | null | undefined, SdkLoopResult["completion"]]>([
    ["end_turn", { state: "complete" }],
    ["stop_sequence", { state: "complete" }],
    ["max_tokens", { state: "interrupted", reason: "token_limit" }],
    ["model_context_window_exceeded", { state: "interrupted", reason: "token_limit" }],
    ["refusal", { state: "interrupted", reason: "refusal" }],
    ["pause_turn", { state: "interrupted", reason: "not_final" }],
    ["a_new_reason", { state: "unknown" }],
    [null, { state: "unknown" }],
    [undefined, { state: "unknown" }],
  ])("reports the stop reason %s of a last turn with text", async (stopReason, completion) => {
    mockCreate.mockResolvedValueOnce(toolTurn()).mockResolvedValueOnce(turn(stopReason, "report"));

    const result = await runSdkToolLoop("system", "user", { repoPath: "." });

    expect(result).toMatchObject({ content: "report", turnCount: 2, completion });
  });

  it.each<[string, string, SdkLoopResult["completion"]]>([
    ["cannot prove the end", "end_turn", { state: "unknown" }],
    ["keeps its own interruption", "max_tokens", { state: "interrupted", reason: "token_limit" }],
  ])("an empty last turn after an earlier text %s", async (_label, stopReason, completion) => {
    mockCreate.mockResolvedValueOnce(toolTurn("fragment")).mockResolvedValueOnce(turn(stopReason));

    const result = await runSdkToolLoop("system", "user", { repoPath: "." });

    expect(result).toMatchObject({ content: "fragment", completion });
  });

  it.each<[string | null, SdkLoopResult["completion"]]>([
    ["end_turn", { state: "interrupted", reason: "empty_answer" }],
    [null, { state: "interrupted", reason: "empty_answer" }],
    // The engine says why it stopped, and that reason is the better one.
    ["max_tokens", { state: "interrupted", reason: "token_limit" }],
    ["refusal", { state: "interrupted", reason: "refusal" }],
  ])("reports how the answer ended when no turn had text (%s)", async (stopReason, completion) => {
    mockCreate.mockResolvedValueOnce(toolTurn()).mockResolvedValueOnce(turn(stopReason));

    const result = await runSdkToolLoop("system", "user", { repoPath: "." });

    expect(result).toMatchObject({ content: "", completion });
  });

  it.each([["with an earlier text", "fragment"], ["with no text", ""]])(
    "reports the turn limit %s",
    async (_label, text) => {
      mockCreate.mockResolvedValue(toolTurn(text));

      const result = await runSdkToolLoop("system", "user", { repoPath: ".", maxTurns: 1 });

      expect(result).toMatchObject({
        exhaustedMaxTurns: true,
        completion: { state: "interrupted", reason: "max_turns" },
      });
    }
  );

  it("puts no end signal on the partial result of an error", async () => {
    mockCreate
      .mockResolvedValueOnce(toolTurn("fragment"))
      .mockRejectedValueOnce(new Error("the connection closed"));

    const error = await runSdkToolLoop("system", "user", { repoPath: "." }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(SdkLoopError);
    expect((error as SdkLoopError).partialResult).toMatchObject({ content: "fragment" });
    expect((error as SdkLoopError).partialResult).not.toHaveProperty("completion");
  });

  it("sendPromptViaSdk passes the signal on", async () => {
    mockCreate.mockResolvedValueOnce(turn("max_tokens", "fragment"));

    const response = await sendPromptViaSdk("system", "user", ".");

    expect(response.completion).toEqual({ state: "interrupted", reason: "token_limit" });
  });
});

describe("runSdkToolLoop: graph store in the tool context", () => {
  const GRAPH_DB_PATH = "/clones/graphs/project-1/graph.sqlite";
  let queryGraphSpy: ReturnType<typeof vi.spyOn<typeof auditToolExecutors, "query_graph">>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Drop the queued replies an earlier case left unconsumed.
    mockCreate.mockReset();
    queryGraphSpy = vi
      .spyOn(auditToolExecutors, "query_graph")
      .mockResolvedValue("## query_graph(find_by_name) — 0 row(s)");
    mockCreate
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "tool-graph",
            name: "query_graph",
            input: { action: "find_by_name", args: { name_pattern: "login" } },
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      })
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "done" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
  });

  afterEach(() => {
    queryGraphSpy.mockRestore();
  });

  it("passes graphDbPath to the executor context", async () => {
    await runSdkToolLoop("system", "user", { repoPath: "/repo", graphDbPath: GRAPH_DB_PATH });

    expect(queryGraphSpy).toHaveBeenCalledOnce();
    expect(queryGraphSpy.mock.calls[0][1]).toEqual({
      repoPath: "/repo",
      graphDbPath: GRAPH_DB_PATH,
    });
  });

  it("passes graphDbPath: null when the option is missing", async () => {
    await runSdkToolLoop("system", "user", { repoPath: "/repo" });

    expect(queryGraphSpy.mock.calls[0][1]).toEqual({ repoPath: "/repo", graphDbPath: null });
  });

  it("sendPromptViaSdk threads graphDbPath into the loop", async () => {
    await sendPromptViaSdk("system", "user", "/repo", { graphDbPath: GRAPH_DB_PATH });

    expect(queryGraphSpy.mock.calls[0][1]).toEqual({
      repoPath: "/repo",
      graphDbPath: GRAPH_DB_PATH,
    });
  });
});

describe("runSdkToolLoop: tool calls of one turn", () => {
  const toolUse = (id: string, name: string, input: unknown) => ({
    type: "tool_use",
    id,
    name,
    input,
  });

  function replyWithToolTurn(content: unknown[]) {
    mockCreate
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "tool_use",
        content,
        usage: { input_tokens: 1, output_tokens: 1 },
      })
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "done" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
  }

  const toolResults = () =>
    mockCreate.mock.calls[1][0].messages.at(-1).content as Array<{
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    }>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockReset();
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
    const calls = Array.from({ length: 16 }, (_, index) => toolUse(String(index), "Read", { index }));
    replyWithToolTurn(calls);
    const outcome = runSdkToolLoop("system", "user", {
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
    replyWithToolTurn(ids.map((id, index) => toolUse(id, "Read", { index })));

    const result = await runSdkToolLoop("system", "user", { repoPath: "/repo" });

    expect(read).toHaveBeenCalledTimes(16);
    expect(maxActive).toBe(4);
    const results = toolResults();
    expect(results.map((block) => block.tool_use_id)).toEqual(ids);
    expect(results.slice(0, 16).map((block) => block.content)).toEqual(
      ids.slice(0, 16).map((_, index) => `output ${index}`)
    );
    expect(results.slice(0, 16).some((block) => block.is_error)).toBe(false);
    for (const block of results.slice(16)) {
      expect(block).toMatchObject({
        type: "tool_result",
        content: "too many tool calls in one turn",
        is_error: true,
      });
    }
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
    replyWithToolTurn(
      Array.from({ length: 6 }, (_, index) => toolUse(`tool-${index}`, "Read", { index }))
    );

    await runSdkToolLoop("system", "user", { repoPath: "/repo" });

    expect(toolResults().map((block) => block.content)).toEqual([
      "output 0",
      "File not found",
      "output 2",
      "output 3",
      "output 4",
      "output 5",
    ]);
    expect(toolResults()[1].is_error).toBe(true);
  });

  it("refuses query_graph when the request did not offer it", async () => {
    const queryGraph = vi.spyOn(auditToolExecutors, "query_graph").mockResolvedValue("rows");
    replyWithToolTurn([toolUse("tool-graph", "query_graph", { action: "bridges" })]);

    const result = await runSdkToolLoop("system", "user", {
      repoPath: "/repo",
      graphDbPath: "/clones/graphs/project-1/graph.sqlite",
      tools: auditToolDefinitions.filter((tool) => tool.name !== "query_graph"),
    });

    expect(queryGraph).not.toHaveBeenCalled();
    expect(toolResults()).toMatchObject([
      {
        type: "tool_result",
        tool_use_id: "tool-graph",
        content: "Tool 'query_graph' was not offered",
        is_error: true,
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
});
