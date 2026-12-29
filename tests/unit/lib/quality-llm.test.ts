import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => ({
  prisma: { appSetting: (await import("@tests/helpers/app-settings-store")).appSettingsStore.delegate },
}));

const mockResolveBackend = vi.hoisted(() => vi.fn());
const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockSendCli = vi.hoisted(() => vi.fn());
const mockSendCodex = vi.hoisted(() => vi.fn());
const mockSendOpenRouter = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveBackend(...args),
}));
vi.mock("@/lib/audit/claude-client", () => ({
  sendPrompt: (...args: unknown[]) => mockSendPrompt(...args),
}));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mockSendCli(...args),
}));
vi.mock("@/lib/audit/codex-cli-client", () => ({
  sendPromptViaCodexCli: (...args: unknown[]) => mockSendCodex(...args),
}));
vi.mock("@/lib/audit/openrouter-client", () => ({
  sendOpenRouterCompletion: (...args: unknown[]) => mockSendOpenRouter(...args),
}));

import { sendQualityPrompt } from "@/lib/audit/quality-llm";

const response = { content: '{"ok":true}', model: "m", inputTokens: 1, outputTokens: 1 };

describe("sendQualityPrompt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendPrompt.mockResolvedValue(response);
    mockSendCli.mockResolvedValue(response);
    mockSendCodex.mockResolvedValue(response);
    mockSendOpenRouter.mockResolvedValue(response);
  });

  it("uses the Anthropic API path for non-CLI engines", async () => {
    mockResolveBackend.mockResolvedValue({ engine: "claude_api" });

    const result = await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: [],
    });

    expect(result.viaCli).toBe(false);
    expect(mockSendPrompt).toHaveBeenCalledTimes(1);
    expect(mockSendCli).not.toHaveBeenCalled();
    expect(mockSendCodex).not.toHaveBeenCalled();
    const [, , opts] = mockSendPrompt.mock.calls[0];
    expect(opts).toMatchObject({ model: "claude-sonnet-4-6", keySource: "managed" });
    expect(opts).not.toHaveProperty("maxAttempts");
  });

  it("forwards the requested Anthropic API attempt limit", async () => {
    await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: [],
      engine: "claude_api",
      apiMaxAttempts: 1,
    });

    const [, , opts] = mockSendPrompt.mock.calls[0];
    expect(opts).toMatchObject({ maxAttempts: 1 });
  });

  it.each([
    ["claude_api", mockSendPrompt, 2],
    ["openrouter", mockSendOpenRouter, 2],
    ["claude_cli", mockSendCli, 3],
    ["codex_cli", mockSendCodex, 3],
  ] as const)("forwards the abort signal to %s", async (engine, client, optsIndex) => {
    const { signal } = new AbortController();

    await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      engine,
      repoPath: "/repo",
      cliTools: [],
      signal,
    });
    expect(client.mock.calls[0][optsIndex].signal).toBe(signal);

    await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      engine,
      repoPath: "/repo",
      cliTools: [],
    });
    expect(client.mock.calls[1][optsIndex]).not.toHaveProperty("signal");
  });

  it("forwards a BYOK key source and apiKey to the API path", async () => {
    const result = await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: [],
      engine: "claude_api",
      keySource: "byok",
      apiKey: "sk-test",
    });

    expect(result.viaCli).toBe(false);
    expect(mockSendPrompt).toHaveBeenCalledTimes(1);
    const [, , opts] = mockSendPrompt.mock.calls[0];
    expect(opts).toMatchObject({ keySource: "byok", apiKey: "sk-test" });
  });

  it("resolves the backend with allowMissingApiKey for a BYOK run without an engine (MIN-5)", async () => {
    mockResolveBackend.mockResolvedValue({ engine: "claude_api" });

    await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: [],
      keySource: "byok",
      apiKey: "sk-test",
    });

    expect(mockResolveBackend).toHaveBeenCalledWith(null, { allowMissingApiKey: true });
  });

  it("resolves the backend WITHOUT allowMissingApiKey for a managed run without an engine (MIN-5)", async () => {
    mockResolveBackend.mockResolvedValue({ engine: "claude_api" });

    await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: [],
    });

    expect(mockResolveBackend).toHaveBeenCalledWith(null, { allowMissingApiKey: false });
  });

  it("throws on the API path when keySource is byok but apiKey is missing (MIN-3)", async () => {
    // Without this guard, sendPrompt → getClient(undefined) silently falls back to
    // the platform ANTHROPIC_API_KEY, billing the platform for a BYOK run. Fail loud.
    await expect(
      sendQualityPrompt("sys", "user", {
        apiModel: "claude-sonnet-4-6",
        repoPath: "/repo",
        cliTools: [],
        engine: "claude_api",
        keySource: "byok",
        // apiKey intentionally omitted
      })
    ).rejects.toThrow(/byok/i);

    expect(mockSendPrompt).not.toHaveBeenCalled();
  });

  it("routes through the Claude CLI when that engine is selected", async () => {
    mockResolveBackend.mockResolvedValue({ engine: "claude_cli" });

    const result = await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: [],
    });

    expect(result.viaCli).toBe(true);
    expect(mockSendCli).toHaveBeenCalledTimes(1);
    expect(mockSendPrompt).not.toHaveBeenCalled();
  });

  it.each([
    ["claude_cli", mockSendCli],
    ["codex_cli", mockSendCodex],
  ] as const)("runs %s in the repository the caller names", async (engine, client) => {
    await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/clones/project-1",
      cliTools: [],
      engine,
    });

    expect(client).toHaveBeenCalledTimes(1);
    expect(client.mock.calls[0][2]).toBe("/clones/project-1");
  });

  // Without a repository, a CLI engine would run in the app's own source tree.
  it.each(["claude_cli", "codex_cli", "claude_api", "openrouter"] as const)(
    "refuses an empty repository path on %s before any engine starts",
    async (engine) => {
      await expect(
        sendQualityPrompt("sys", "user", {
          apiModel: "claude-sonnet-4-6",
          repoPath: "",
          cliTools: [],
          engine,
        })
      ).rejects.toThrow("Quality call needs the repository path");

      for (const client of [mockSendCli, mockSendCodex, mockSendPrompt, mockSendOpenRouter]) {
        expect(client).not.toHaveBeenCalled();
      }
    }
  );

  it("skips backend resolution when the caller provides an engine override", async () => {
    const result = await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: ["Read", "Grep", "Glob"],
      engine: "claude_cli",
      model: "opus[1m]",
      cliMaxTurns: 5,
    });

    expect(result.viaCli).toBe(true);
    expect(mockResolveBackend).not.toHaveBeenCalled();
    expect(mockSendCli).toHaveBeenCalledWith("sys", "user", "/repo", {
      model: "opus[1m]",
      timeoutMs: 120_000,
      maxTurns: 5,
      tools: ["Read", "Grep", "Glob"],
    });
  });

  it("turns every Claude CLI tool off for an empty list (Option A+)", async () => {
    const result = await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      engine: "claude_cli",
      cliTools: [],
    });

    expect(result.viaCli).toBe(true);
    expect(mockSendCli).toHaveBeenCalledWith("sys", "user", "/repo", {
      model: "sonnet",
      timeoutMs: 120_000,
      maxTurns: 2,
      tools: [],
    });
  });

  it("keeps the run model for a Codex quality check", async () => {
    await sendQualityPrompt("sys", "user", {
      apiModel: "unused", repoPath: "/repo", cliTools: [], engine: "codex_cli", model: "run-model",
    });
    expect(mockSendCodex.mock.calls[0][3]).toMatchObject({ model: "run-model", reasoningEffort: "low" });
  });

  it("routes through Codex with low reasoning effort", async () => {
    mockResolveBackend.mockResolvedValue({ engine: "codex_cli" });

    const result = await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      repoPath: "/repo",
      cliTools: [],
    });

    expect(result.viaCli).toBe(true);
    expect(mockSendCodex).toHaveBeenCalledTimes(1);
    expect(mockSendPrompt).not.toHaveBeenCalled();
    const [, , , opts] = mockSendCodex.mock.calls[0];
    expect(opts).toMatchObject({ reasoningEffort: "low" });
  });

  it("routes through OpenRouter plain completion with the selected model", async () => {
    const result = await sendQualityPrompt("sys", "user", {
      apiModel: "claude-sonnet-4-6",
      model: "mimo/mimo-v2.5-pro",
      repoPath: "/repo",
      cliTools: [],
      engine: "openrouter",
    });

    expect(result.viaCli).toBe(false);
    expect(mockSendOpenRouter).toHaveBeenCalledWith("sys", "user", {
      model: "mimo/mimo-v2.5-pro",
      temperature: 0,
      timeoutMs: 30_000,
    });
    expect(mockSendPrompt).not.toHaveBeenCalled();
  });
});
