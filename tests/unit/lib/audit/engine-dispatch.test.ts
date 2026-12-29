import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * One exhaustive dispatch picks the client for a plain prompt (prompt
 * generation, phase detection). Each engine reaches its own client, with the
 * timeout of its kind and the caller's abort signal. No engine falls through to
 * the Anthropic key.
 */

vi.mock("@/lib/prisma", async () => ({
  prisma: { appSetting: (await import("@tests/helpers/app-settings-store")).appSettingsStore.delegate },
}));

const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockSendPromptViaCli = vi.hoisted(() => vi.fn());
const mockSendPromptViaCodexCli = vi.hoisted(() => vi.fn());
const mockSendOpenRouterCompletion = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/claude-client", () => ({
  sendPrompt: (...args: unknown[]) => mockSendPrompt(...args),
}));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mockSendPromptViaCli(...args),
}));
vi.mock("@/lib/audit/codex-cli-client", () => ({
  sendPromptViaCodexCli: (...args: unknown[]) => mockSendPromptViaCodexCli(...args),
}));
vi.mock("@/lib/audit/openrouter-client", () => ({
  sendOpenRouterCompletion: (...args: unknown[]) => mockSendOpenRouterCompletion(...args),
}));

import { sendPlainPrompt, type PlainPromptOptions } from "@/lib/audit/engine-dispatch";
import type { AuditEngine } from "@/lib/audit/engine-helpers";

const RESPONSE = {
  content: "# ok",
  tokensUsed: 10,
  inputTokens: 8,
  outputTokens: 2,
  model: "m",
  durationMs: 1,
};

function options(overrides: Partial<PlainPromptOptions> = {}): PlainPromptOptions {
  return {
    repoPath: "/repo",
    cliTimeoutMs: 900_000,
    apiTimeoutMs: 120_000,
    cliMaxTurns: 10,
    engineModel: null,
    keyConfig: { source: "managed" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSendPrompt.mockResolvedValue(RESPONSE);
  mockSendPromptViaCli.mockResolvedValue(RESPONSE);
  mockSendPromptViaCodexCli.mockResolvedValue(RESPONSE);
  mockSendOpenRouterCompletion.mockResolvedValue(RESPONSE);
});

function calledClients() {
  return {
    sendPrompt: mockSendPrompt.mock.calls.length,
    sendPromptViaCli: mockSendPromptViaCli.mock.calls.length,
    sendPromptViaCodexCli: mockSendPromptViaCodexCli.mock.calls.length,
    sendOpenRouterCompletion: mockSendOpenRouterCompletion.mock.calls.length,
  };
}

describe("sendPlainPrompt", () => {
  it.each(["claude_cli", "codex_cli"] as const)("passes the launch model to %s", async engine => {
    await sendPlainPrompt(engine, "sys", "user", options({ engineModel: "pinned" }));
    const client = engine === "claude_cli" ? mockSendPromptViaCli : mockSendPromptViaCodexCli;
    expect(client.mock.calls[0][3].model).toBe("pinned");
  });

  it("claude_cli: the Claude CLI in the repo, with the CLI timeout, the turn bound and the signal", async () => {
    const signal = new AbortController().signal;

    const response = await sendPlainPrompt("claude_cli", "sys", "user", options({ signal }));

    expect(response).toBe(RESPONSE);
    expect(calledClients()).toEqual({
      sendPrompt: 0,
      sendPromptViaCli: 1,
      sendPromptViaCodexCli: 0,
      sendOpenRouterCompletion: 0,
    });
    expect(mockSendPromptViaCli).toHaveBeenCalledWith("sys", "user", "/repo", {
      model: "sonnet",
      timeoutMs: 900_000,
      maxTurns: 10,
      signal,
    });
    expect(mockSendPromptViaCli.mock.calls[0][3].signal).toBe(signal);
  });

  it("codex_cli: the Codex CLI in the repo, with the CLI timeout and the signal", async () => {
    const signal = new AbortController().signal;

    await sendPlainPrompt("codex_cli", "sys", "user", options({ signal }));

    expect(calledClients()).toEqual({
      sendPrompt: 0,
      sendPromptViaCli: 0,
      sendPromptViaCodexCli: 1,
      sendOpenRouterCompletion: 0,
    });
    expect(mockSendPromptViaCodexCli).toHaveBeenCalledWith("sys", "user", "/repo", {
      model: "@default",
      timeoutMs: 900_000,
      signal,
    });
    expect(mockSendPromptViaCodexCli.mock.calls[0][3].signal).toBe(signal);
  });

  it.each(["claude_api", "claude_sdk"] as const)(
    "%s on the managed key: Anthropic, with the API timeout and the signal, no key of its own",
    async (engine) => {
      const signal = new AbortController().signal;

      await sendPlainPrompt(engine, "sys", "user", options({ signal }));

      expect(calledClients()).toEqual({
        sendPrompt: 1,
        sendPromptViaCli: 0,
        sendPromptViaCodexCli: 0,
        sendOpenRouterCompletion: 0,
      });
      const callOptions = mockSendPrompt.mock.calls[0][2];
      expect(callOptions).toEqual({ timeoutMs: 120_000, signal });
      expect(callOptions.signal).toBe(signal);
      expect(callOptions).not.toHaveProperty("apiKey");
    }
  );

  it.each(["claude_api", "claude_sdk"] as const)(
    "%s on BYOK: Anthropic on the user's key",
    async (engine) => {
      await sendPlainPrompt(
        engine,
        "sys",
        "user",
        options({ keyConfig: { source: "byok", apiKey: "sk-ant-user" } })
      );

      expect(mockSendPrompt).toHaveBeenCalledWith("sys", "user", {
        timeoutMs: 120_000,
        apiKey: "sk-ant-user",
        keySource: "byok",
      });
    }
  );

  it("refuses a BYOK call that carries no key, so the platform key never pays for it", async () => {
    await expect(
      sendPlainPrompt("claude_api", "sys", "user", options({ keyConfig: { source: "byok" } }))
    ).rejects.toThrow(/byok/i);
    expect(mockSendPrompt).not.toHaveBeenCalled();
  });

  it("openrouter: OpenRouter on the run's model, with the API timeout and the signal", async () => {
    const signal = new AbortController().signal;

    await sendPlainPrompt(
      "openrouter",
      "sys",
      "user",
      options({ engineModel: "x-ai/grok-4.6", signal })
    );

    expect(calledClients()).toEqual({
      sendPrompt: 0,
      sendPromptViaCli: 0,
      sendPromptViaCodexCli: 0,
      sendOpenRouterCompletion: 1,
    });
    expect(mockSendOpenRouterCompletion).toHaveBeenCalledWith("sys", "user", {
      model: "x-ai/grok-4.6",
      timeoutMs: 120_000,
      signal,
    });
    expect(mockSendOpenRouterCompletion.mock.calls[0][2].signal).toBe(signal);
  });

  it("openrouter without a model: the client picks its default model", async () => {
    await sendPlainPrompt("openrouter", "sys", "user", options({ engineModel: null }));

    expect(mockSendOpenRouterCompletion).toHaveBeenCalledTimes(1);
    expect(mockSendOpenRouterCompletion.mock.calls[0][2].model).toBeUndefined();
    expect(mockSendPrompt).not.toHaveBeenCalled();
  });

  it("openrouter never spends the Anthropic key, even on a BYOK project", async () => {
    await sendPlainPrompt(
      "openrouter",
      "sys",
      "user",
      options({ keyConfig: { source: "byok", apiKey: "sk-ant-user" } })
    );

    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(mockSendOpenRouterCompletion.mock.calls[0][2]).not.toHaveProperty("apiKey");
  });

  it("throws on an engine it does not know, instead of falling back to Anthropic", async () => {
    await expect(
      sendPlainPrompt("gemini_cli" as AuditEngine, "sys", "user", options())
    ).rejects.toThrow(/gemini_cli/);
    expect(calledClients()).toEqual({
      sendPrompt: 0,
      sendPromptViaCli: 0,
      sendPromptViaCodexCli: 0,
      sendOpenRouterCompletion: 0,
    });
  });
});
