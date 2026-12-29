import type { ClaudeKeyConfig } from "./anthropic-key";
import { sendPrompt, type ClaudeResponse } from "./claude-client";
import { sendPromptViaCli } from "./claude-cli-client";
import { sendPromptViaCodexCli } from "./codex-cli-client";
import { resolveCliModel } from "./cli-settings";
import type { AuditEngine } from "./engine-helpers";
import { sendOpenRouterCompletion } from "./openrouter-client";

export interface PlainPromptOptions {
  /** Working directory of the CLI engines (the local checkout). */
  repoPath: string;
  /** Timeout of the CLI engines: they spawn a process, so they get more time. */
  cliTimeoutMs: number;
  /** Timeout of the API engines (Anthropic and OpenRouter). */
  apiTimeoutMs: number;
  /** Turn bound of the Claude CLI. Unset keeps the CLI default. */
  cliMaxTurns?: number;
  /** The run's CLI snapshot or curated OpenRouter model. */
  engineModel?: string | null;
  /** The Anthropic key the call spends. Only the Anthropic engines read it. */
  keyConfig: ClaudeKeyConfig;
  /** Cancels the call in flight, on every engine. */
  signal?: AbortSignal;
}

/**
 * Send one plain prompt (no tool loop) to the client of `engine`. The switch is
 * exhaustive: an engine without a branch fails the build, and the `default`
 * branch throws at runtime. No engine falls through to the Anthropic key.
 */
export async function sendPlainPrompt(
  engine: AuditEngine,
  systemPrompt: string,
  userMessage: string,
  opts: PlainPromptOptions
): Promise<ClaudeResponse> {
  switch (engine) {
    case "claude_cli":
      return sendPromptViaCli(systemPrompt, userMessage, opts.repoPath, {
        model: await resolveCliModel(engine, opts.engineModel),
        timeoutMs: opts.cliTimeoutMs,
        maxTurns: opts.cliMaxTurns,
        signal: opts.signal,
      });
    case "codex_cli":
      return sendPromptViaCodexCli(systemPrompt, userMessage, opts.repoPath, {
        model: await resolveCliModel(engine, opts.engineModel),
        timeoutMs: opts.cliTimeoutMs,
        signal: opts.signal,
      });
    case "claude_api":
    case "claude_sdk": {
      const { keyConfig } = opts;
      // Without the user's key, the client would fall back to the platform key
      // and bill the platform for a call the user pays for.
      if (keyConfig.source === "byok" && !keyConfig.apiKey) {
        throw new Error("sendPlainPrompt: keySource is 'byok' but no apiKey was supplied");
      }
      return sendPrompt(systemPrompt, userMessage, {
        timeoutMs: opts.apiTimeoutMs,
        signal: opts.signal,
        ...(keyConfig.source === "byok"
          ? { apiKey: keyConfig.apiKey, keySource: keyConfig.source }
          : {}),
      });
    }
    case "openrouter":
      return sendOpenRouterCompletion(systemPrompt, userMessage, {
        model: opts.engineModel ?? undefined,
        timeoutMs: opts.apiTimeoutMs,
        signal: opts.signal,
      });
    default: {
      const unreachable: never = engine;
      throw new Error(`sendPlainPrompt: unsupported engine "${String(unreachable)}"`);
    }
  }
}
