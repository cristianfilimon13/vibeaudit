import type { ClaudeKeySource } from "./anthropic-key";
import { resolveAuditBackend, type AuditEngine } from "./backend";
import { sendPrompt, type ClaudeResponse } from "./claude-client";
import { sendPromptViaCli } from "./claude-cli-client";
import { sendPromptViaCodexCli } from "./codex-cli-client";
import { resolveCliModel } from "./cli-settings";
import { sendOpenRouterCompletion } from "./openrouter-client";

export interface QualityPromptResult {
  response: ClaudeResponse;
  /**
   * True when the call ran through a local CLI engine (claude_cli / codex_cli),
   * which uses the user's subscription — so there is no platform API cost to
   * record and no Anthropic credit dependency.
   */
  viaCli: boolean;
}

export interface QualityPromptOptions {
  /** Anthropic model used only on the API path (the CLI path uses its own model). */
  apiModel: string;
  /** CLI snapshot or OpenRouter model selected for this run. */
  model?: string;
  /**
   * Working directory for CLI engines (the cloned repo). Required, with no
   * fallback: in any other directory the CLI could read the app's own source.
   */
  repoPath: string;
  /** Force a specific audit engine instead of resolving the global backend. */
  engine?: AuditEngine;
  /** Timeout for the API path. */
  apiTimeoutMs?: number;
  /** Override the number of attempts for Anthropic API calls. */
  apiMaxAttempts?: number;
  /** Timeout for CLI engines (they spawn a subprocess, so allow more). */
  cliTimeoutMs?: number;
  /** Max turns for the Claude CLI path. */
  cliMaxTurns?: number;
  /**
   * Tool allowlist for the Claude CLI path. Required: each caller names the
   * tools its model needs. Pass `[]` to disable every tool — for callers (the
   * reviewer, Option A+) whose prompt already carries deterministic evidence
   * and needs no filesystem access. It does not limit the Codex CLI, which
   * keeps its read-only shell in `repoPath`.
   */
  cliTools: string[];
  /**
   * Key source for the API path only. Defaults to "managed" (back-compat).
   * When "byok", `apiKey` MUST be supplied; the call runs on the user's key
   * and burns no platform credit. CLI engines ignore this entirely (they use
   * the user's subscription and are already $0).
   */
  keySource?: ClaudeKeySource;
  /** Decrypted BYOK key, required iff keySource === "byok". */
  apiKey?: string;
  /** Cancels the call in flight and its retries, on every engine. */
  signal?: AbortSignal;
}

/**
 * Run a platform quality-gate prompt — the refinement reviewer and the reconcile
 * semantic matcher — through whatever engine the audit is configured for, exactly
 * like `rescan.ts` already does for fix re-checks.
 *
 * On a CLI engine the step uses the user's subscription, so the quality gate
 * works without Anthropic API credits. These prompts are small, self-contained
 * JSON classifications (not deep audits), so the codex path runs with `low`
 * reasoning to keep per-call latency down. The API engine keeps the Sonnet
 * platform-key path unchanged.
 */
export async function sendQualityPrompt(
  systemPrompt: string,
  userPrompt: string,
  opts: QualityPromptOptions
): Promise<QualityPromptResult> {
  if (!opts.repoPath) {
    throw new Error("Quality call needs the repository path");
  }

  // MIN-5: when the caller didn't pin an engine and is a BYOK run, resolve the
  // backend with allowMissingApiKey so a missing PLATFORM key doesn't throw —
  // the BYOK key (opts.apiKey) is what the API path will use. Managed runs still
  // fail fast on a missing platform key, as before.
  const engine =
    opts.engine ??
    (await resolveAuditBackend(null, { allowMissingApiKey: opts.keySource === "byok" })).engine;
  const cliTimeoutMs = opts.cliTimeoutMs ?? 120_000;
  const signal = opts.signal ? { signal: opts.signal } : {};

  if (engine === "claude_cli") {
    return {
      response: await sendPromptViaCli(systemPrompt, userPrompt, opts.repoPath, {
        model: await resolveCliModel(engine, opts.model),
        timeoutMs: cliTimeoutMs,
        maxTurns: opts.cliMaxTurns ?? 2,
        tools: opts.cliTools,
        ...signal,
      }),
      viaCli: true,
    };
  }

  if (engine === "codex_cli") {
    return {
      response: await sendPromptViaCodexCli(systemPrompt, userPrompt, opts.repoPath, {
        model: await resolveCliModel(engine, opts.model),
        timeoutMs: cliTimeoutMs,
        reasoningEffort: "low",
        ...signal,
      }),
      viaCli: true,
    };
  }

  if (engine === "openrouter") {
    return {
      response: await sendOpenRouterCompletion(systemPrompt, userPrompt, {
        model: opts.model,
        temperature: 0,
        timeoutMs: opts.apiTimeoutMs ?? 30_000,
        ...signal,
      }),
      viaCli: false,
    };
  }

  // MIN-3: a BYOK run on the API path MUST carry the user's key. Without this
  // guard, sendPrompt → getClient(undefined) silently falls back to the platform
  // ANTHROPIC_API_KEY and bills the platform for a run the user is paying for.
  // Unreachable today (callers thread the key or skip), but fail loud to stop a
  // future caller from regressing into a silent cost leak.
  if (opts.keySource === "byok" && !opts.apiKey) {
    throw new Error(
      "sendQualityPrompt: keySource is 'byok' but no apiKey was supplied"
    );
  }

  return {
    response: await sendPrompt(systemPrompt, userPrompt, {
      model: opts.apiModel,
      temperature: 0,
      timeoutMs: opts.apiTimeoutMs ?? 30_000,
      keySource: opts.keySource ?? "managed",
      apiKey: opts.apiKey,
      ...(opts.apiMaxAttempts !== undefined ? { maxAttempts: opts.apiMaxAttempts } : {}),
      ...signal,
    }),
    viaCli: false,
  };
}
