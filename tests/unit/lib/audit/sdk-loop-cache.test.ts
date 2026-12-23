import { mkdtemp, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { MessageCreateParams, MessageParam } from "@anthropic-ai/sdk/resources/messages/messages";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn());

vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn(function AnthropicMock() {
    return { messages: { create: mockCreate } };
  }),
}));

vi.mock("@/lib/logger", () => ({
  log: {
    warn: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

import { runSdkToolLoop, withConversationCacheMarker } from "@/lib/audit/sdk-loop";

function countCacheMarkersInMessages(messages: MessageParam[]): number {
  return messages.reduce((count, message) => {
    if (typeof message.content === "string") return count;
    return (
      count +
      message.content.filter((block) => "cache_control" in block && block.cache_control).length
    );
  }, 0);
}

function countRequestBreakpoints(request: MessageCreateParams): number {
  const toolMarkers = request.tools?.filter((tool) => "cache_control" in tool && tool.cache_control).length ?? 0;
  const systemBlocks = Array.isArray(request.system) ? request.system : [];
  const systemMarkers = systemBlocks.filter((block) => block.cache_control).length;
  const messageMarkers = countCacheMarkersInMessages(request.messages);

  return toolMarkers + systemMarkers + messageMarkers;
}

describe("withConversationCacheMarker", () => {
  it("marks the last block of the last user message without mutating the input", () => {
    const messages: MessageParam[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "graph", cache_control: { type: "ephemeral" } },
          { type: "text", text: "rest" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "working" }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }],
      },
    ];

    const marked = withConversationCacheMarker(messages);

    expect(marked).not.toBe(messages);
    expect(marked[0]).toBe(messages[0]);
    expect(marked[1]).toBe(messages[1]);
    expect(marked[2]).not.toBe(messages[2]);
    expect(messages[2].content[0]).not.toHaveProperty("cache_control");
    expect(marked[2].content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tool-1",
      cache_control: { type: "ephemeral" },
    });
    expect(marked[0].content[0]).toMatchObject({
      type: "text",
      text: "graph",
      cache_control: { type: "ephemeral" },
    });
  });

  it("normalizes string content into a text block before adding the marker", () => {
    const messages: MessageParam[] = [{ role: "user", content: "hello" }];

    const marked = withConversationCacheMarker(messages);

    expect(marked[0].content).toEqual([
      {
        type: "text",
        text: "hello",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(messages[0].content).toBe("hello");
  });
});

describe("runSdkToolLoop cache breakpoints", () => {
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

  it("keeps exactly one sliding message marker across two turns without graph context", async () => {
    const repoPath = await mkdtemp(join(tmpdir(), "vibeaudit-loop-cache-"));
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
        usage: { input_tokens: 2, output_tokens: 3 },
      });

    await runSdkToolLoop("system", "user", { repoPath });

    const firstRequest = mockCreate.mock.calls[0][0] as MessageCreateParams;
    const secondRequest = mockCreate.mock.calls[1][0] as MessageCreateParams;

    expect(countCacheMarkersInMessages(firstRequest.messages)).toBe(1);
    expect(countCacheMarkersInMessages(secondRequest.messages)).toBe(1);
    expect(firstRequest.messages[0].content).toEqual([
      { type: "text", text: "user", cache_control: { type: "ephemeral" } },
    ]);
    expect(secondRequest.messages.at(-1)?.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tool-1",
      cache_control: { type: "ephemeral" },
    });
    expect(countRequestBreakpoints(firstRequest)).toBeLessThanOrEqual(4);
    expect(countRequestBreakpoints(secondRequest)).toBeLessThanOrEqual(4);
  });

  it("stays within four total breakpoints on both turns when graph context already uses one", async () => {
    const repoPath = await mkdtemp(join(tmpdir(), "vibeaudit-loop-graph-"));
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
        usage: { input_tokens: 2, output_tokens: 3 },
      });

    await runSdkToolLoop(
      "system",
      [
        { type: "text", text: "graph context", cache_control: { type: "ephemeral" } },
        { type: "text", text: "rest of message" },
      ],
      { repoPath }
    );

    const firstRequest = mockCreate.mock.calls[0][0] as MessageCreateParams;
    const secondRequest = mockCreate.mock.calls[1][0] as MessageCreateParams;

    expect(countCacheMarkersInMessages(firstRequest.messages)).toBe(2);
    expect(countCacheMarkersInMessages(secondRequest.messages)).toBe(2);
    expect(firstRequest.messages[0].content[0]).toMatchObject({
      type: "text",
      text: "graph context",
      cache_control: { type: "ephemeral" },
    });
    expect(firstRequest.messages[0].content.at(-1)).toMatchObject({
      type: "text",
      text: "rest of message",
      cache_control: { type: "ephemeral" },
    });
    expect(secondRequest.messages.at(-1)?.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tool-1",
      cache_control: { type: "ephemeral" },
    });
    expect(countRequestBreakpoints(firstRequest)).toBe(4);
    expect(countRequestBreakpoints(secondRequest)).toBe(4);
  });
});
