import { CLI_MODEL_NAME, cliFallback } from "./cli-model";
import { log, scrubSecretsFromText } from "@/lib/logger";
import { validateEnv } from "@/lib/env";
import { classifyStopReason, endOfAnswer, type AnswerCompletion } from "./answer-integrity";
import { AuditCanceledError } from "./cancellation";
import { buildCliEnv, spawnCliProcess, type CliProcessOutput } from "./cli-process";
import type { ClaudeResponse } from "./claude-client";

interface ParsedCliResult {
  content: string;
  /** The CLI's `is_error` flag — true for API errors / unavailable model, where
   * `content` is a human error message, not the model's answer. On a run that
   * died before answering at all, `content` is empty and `stopReason` carries
   * the diagnosis. */
  isError: boolean;
  /** The CLI's `stop_reason`. Kept because on an errored envelope it is the
   * only thing that says *why* the run produced nothing. */
  stopReason: string;
  tokensUsed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  turnCount: number;
  model: string;
  durationMs: number;
  exhaustedMaxTurns: boolean;
  costUsd: number;
}

// Parse `claude -p --output-format json` stdout. The CLI emits a single JSON
// object with `result`, `usage`, `modelUsage`, `num_turns`, `stop_reason`,
// `total_cost_usd`, etc. Returns null if the output doesn't look like JSON
// (lets the caller fall back to treating stdout as raw text).
export function parseCliJsonOutput(stdout: string): ParsedCliResult | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const content = typeof json.result === "string" ? json.result : "";
  const isError = json.is_error === true;

  // `is_error` is read BEFORE `result` is required, and the order is the whole
  // point. A run that dies before answering — cut off mid tool-loop, an
  // unavailable model, an API error — carries `is_error: true` and no `result`
  // key at all. Requiring `result` first meant those payloads returned null,
  // which made the isError guard in sendPromptViaCli unreachable for exactly
  // the failures it was written to catch: the same condition that makes a
  // payload an error also made it unparseable. The envelope then went back to
  // the caller as the model's answer (six silent reviewer failures in one run).
  //
  // No result and no error is still null — that payload is not a CLI envelope
  // we can use, and raw stdout is the better fallback. An empty `result` is a
  // result: the model wrote nothing, and the envelope must not pass for its text.
  if (typeof json.result !== "string" && !isError) return null;

  const usage = (json.usage ?? {}) as Record<string, unknown>;
  const inputTokens = numberOr(usage.input_tokens, 0);
  const outputTokens = numberOr(usage.output_tokens, 0);
  const cacheReadInputTokens = numberOr(usage.cache_read_input_tokens, 0);
  const cacheCreationInputTokens = numberOr(usage.cache_creation_input_tokens, 0);

  const stopReason = typeof json.stop_reason === "string" ? json.stop_reason : "";
  const terminalReason =
    typeof json.terminal_reason === "string" ? json.terminal_reason : "";
  const exhaustedMaxTurns =
    stopReason === "max_turns" ||
    terminalReason === "max_turns" ||
    terminalReason === "exhausted";

  // Pick the model that emitted the most output tokens as the primary one.
  // Subagent calls (e.g. Haiku) show up alongside the main model in `modelUsage`.
  const modelUsage = (json.modelUsage ?? {}) as Record<string, { outputTokens?: number }>;
  let primaryModel = "cli";
  let maxOut = -1;
  for (const [name, mu] of Object.entries(modelUsage)) {
    const out = numberOr(mu?.outputTokens, 0);
    if (out > maxOut) {
      maxOut = out;
      primaryModel = name;
    }
  }

  return {
    content,
    isError,
    stopReason,
    tokensUsed: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    turnCount: numberOr(json.num_turns, 0),
    model: primaryModel,
    durationMs: numberOr(json.duration_ms, 0),
    exhaustedMaxTurns,
    costUsd: numberOr(json.total_cost_usd, 0),
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Describe a run that errored without ever answering.
 *
 * There is no model output to quote here, so the envelope's own fields have to
 * carry the diagnosis. `stop_reason: "tool_use"` at the turn cap is the common
 * one: the model was mid tool-loop when the CLI cut it off.
 */
function describeAnswerlessRun(parsed: ParsedCliResult): string {
  const stopReason = parsed.stopReason || "unknown";
  return `no result after ${parsed.turnCount} turn(s) (stop_reason: ${stopReason})`;
}

/**
 * How the CLI ended the answer. The turn limit comes before `stop_reason`: the
 * last turn of a cut run can carry any reason. Raw text with no envelope proves
 * nothing about its end.
 */
function completionOf(content: string, parsed: ParsedCliResult | null): AnswerCompletion {
  if (parsed?.exhaustedMaxTurns) return { state: "interrupted", reason: "max_turns" };
  return endOfAnswer(content, classifyStopReason(parsed?.stopReason));
}

export async function sendPromptViaCli(
  systemPrompt: string,
  userContent: string,
  repoPath: string,
  options?: {
    model?: string;
    timeoutMs?: number;
    maxTurns?: number;
    tools?: string[];
    signal?: AbortSignal;
  }
): Promise<ClaudeResponse> {
  const signal = options?.signal;
  // Already canceled: spawning at all would be pure waste — the result has
  // nowhere to go.
  if (signal?.aborted) {
    return Promise.reject(
      new AuditCanceledError("Claude CLI call canceled before start")
    );
  }

  const prompt = `${systemPrompt}\n\n${userContent}`;
  const env = validateEnv();
  const model = options?.model ?? cliFallback("claude_cli", env).model;
  if (!CLI_MODEL_NAME.test(model)) throw new Error("Invalid Claude CLI model");
  const cliPath = env.CLAUDE_CLI_PATH || "claude";
  const timeoutMs = options?.timeoutMs ?? 600_000;
  const maxTurns = String(options?.maxTurns ?? env.CLAUDE_CLI_MAX_TURNS ?? 25);
  const start = Date.now();

  log.apiCall("Claude CLI", "exec", {
    cliPath,
    repoPath,
    promptLength: prompt.length,
    maxTurns,
  });

  return new Promise((resolve, reject) => {
    let settled = false;

    const tools = options?.tools ?? ["Read", "Grep", "Glob", "LS"];
    const args = [
      "-p",
      "-",
      "--output-format",
      "json",
      "--max-turns",
      maxTurns,
      "--model",
      model,
      "--tools",
      tools.join(","),
      // Load no MCP server. Without this flag the CLI loads every server of the
      // user's Claude Code config, and since --tools leaves out ToolSearch it
      // sends their schemas inline: one large server can fill the context by
      // itself ("Autocompact is thrashing"). No --mcp-config means none at all.
      "--strict-mcp-config",
      // Read only the user-level settings (the login). The CLI runs inside the
      // audited repo, and its `.claude/settings.json` could add hooks, MCP
      // servers or permissions that run with the worker's rights.
      "--setting-sources",
      "user",
      // Save no session: the file would be a copy of the audited code on disk,
      // and no call ever resumes one.
      "--no-session-persistence",
      // Nothing left to disallow once every tool is already off ("--tools "").
      ...(tools.length > 0
        ? ["--disallowedTools", "Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]
        : []),
    ];
    // The env is an allowlist: the worker's secrets stay out of a process the
    // audited repo can steer.
    const handle = spawnCliProcess(cliPath, args, {
      cwd: repoPath,
      env: buildCliEnv("claude"),
      stdin: prompt,
    });

    const timer = setTimeout(() => {
      // A cap violation can be waiting for the CLI to exit.
      if (settled || handle.stop) return;
      settled = true;
      // SIGTERM to the group, SIGKILL after the grace period: a wedged CLI
      // must not outlive the call that timed it out.
      signal?.removeEventListener("abort", onAbort);
      handle.terminate("timeout");
      void handle.finished.then(() => reject(new Error(`Claude CLI timeout after ${timeoutMs}ms`)));
    }, timeoutMs);

    // A cancel has to reach the subprocess. Without this the child runs
    // to completion on its own schedule and the worker slot stays occupied — a
    // production run (2026-08-20) burned $65.88 and 2h10m past a cancel this way,
    // then threw every domain result away because the run was already terminal.
    const onAbort = () => {
      if (settled || handle.stop) return;
      settled = true;
      clearTimeout(timer);
      // The CLI normally exits on SIGTERM, but a wedged one must not outlive
      // the run that owns it: terminate() sends SIGKILL to the group after the
      // grace period.
      handle.terminate("cancel");
      void handle.finished.then(() => reject(new AuditCanceledError("Claude CLI call canceled")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const onOutput = ({ code, stdout, stderrTail }: CliProcessOutput) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;

      const durationMs = Date.now() - start;

      // Subprocess stderr can echo env/keys; the tail comes already masked.
      if (stderrTail) {
        log.warn("[ClaudeCLI] stderr output", { stderr: stderrTail.slice(0, 500) });
      }

      if (code !== 0) {
        // max turns reached still produces usable output
        if (stdout.length > 200) {
          log.warn("[ClaudeCLI] Non-zero exit but has output, using it", {
            code,
            outputLength: stdout.length,
          });
        } else {
          // stdout is the model's audit output — it can echo repo secrets too.
          // Scrub the whole thing, THEN slice: slicing first could cut a secret
          // so its pattern no longer matches and the prefix leaks.
          const scrubbedStdout = scrubSecretsFromText(stdout).slice(0, 600);
          const error = new Error(
            `Claude CLI exited with code ${code}: ${stderrTail.slice(0, 200) || scrubbedStdout.slice(0, 200)}`
          );
          log.apiError("Claude CLI", "exec", error, {
            code,
            stdoutLength: stdout.length,
            stdoutPreview: scrubbedStdout.slice(0, 300),
            stderr: stderrTail.slice(0, 500),
            cliPath,
            repoPath,
            promptLength: prompt.length,
          });
          reject(error);
          return;
        }
      }

      const parsed = parseCliJsonOutput(stdout);
      if (!parsed) {
        // The size only: here stdout is the text of the answer itself.
        log.warn("[ClaudeCLI] Could not parse JSON output, falling back to raw", {
          stdoutLength: stdout.length,
        });
      }

      // An `is_error` envelope (unavailable model, API error) carries a human
      // error message in `content`, not a model answer. Surface it as a thrown
      // error so callers don't pass the message off as a usable verdict — a bad
      // CLAUDE_CLI_MODEL would otherwise silently degrade every quality call.
      //
      // When the run died before answering there is no message to quote, so the
      // reason is assembled from the envelope instead. Naming the stop reason is
      // the difference between "the reviewer failed" and "the reviewer ran out
      // of turns while calling tools" — one is actionable, the other is noise.
      if (parsed?.isError) {
        const error = new Error(
          `Claude CLI reported an error: ${
            scrubSecretsFromText(parsed.content).slice(0, 200) || describeAnswerlessRun(parsed)
          }`
        );
        log.apiError("Claude CLI", "exec", error, {
          code,
          isError: true,
          stopReason: parsed.stopReason,
          turnCount: parsed.turnCount,
          cliPath,
          repoPath,
        });
        reject(error);
        return;
      }

      log.apiCall("Claude CLI", "exec completed", {
        outputLength: stdout.length,
        durationMs,
        turnCount: parsed?.turnCount,
        tokensUsed: parsed?.tokensUsed,
        costUsd: parsed?.costUsd,
        model: parsed?.model,
        exhaustedMaxTurns: parsed?.exhaustedMaxTurns,
      });

      const content = parsed?.content ?? stdout;
      resolve({
        content,
        tokensUsed: parsed?.tokensUsed ?? 0,
        inputTokens: parsed?.inputTokens ?? 0,
        outputTokens: parsed?.outputTokens ?? 0,
        model: parsed?.model ?? "cli",
        durationMs: parsed?.durationMs ?? durationMs,
        turnCount: parsed?.turnCount,
        cacheReadInputTokens: parsed?.cacheReadInputTokens,
        cacheCreationInputTokens: parsed?.cacheCreationInputTokens,
        exhaustedMaxTurns: parsed?.exhaustedMaxTurns,
        completion: completionOf(content, parsed),
        costUsd: parsed?.costUsd,
      });
    };

    // The CLI did not start, closed its stdin early, or passed the stdout cap.
    const onOutputError = (error: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      log.apiError("Claude CLI", "exec", error);
      reject(error);
    };

    // `reject` as the last step: an error thrown while the output is read must
    // end the call, not leave it open.
    handle.output.finally(() => handle.finished).then(onOutput, onOutputError).catch(reject);
  });
}
