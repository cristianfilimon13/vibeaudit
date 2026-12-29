import { existsSync } from "fs";
import { mkdtemp, readFile, realpath, rm } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { AuditCanceledError } from "./cancellation";
import { CLI_MODEL_NAME, cliFallback, CODEX_DEFAULT_MODEL } from "./cli-model";
import { buildCliEnv, spawnCliProcess, type CliProcessOutput } from "./cli-process";
import { log, scrubSecretsFromText } from "@/lib/logger";
import { validateEnv } from "@/lib/env";
import type { ClaudeResponse } from "./claude-client";

interface CodexTelemetry {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  tokensUsed: number;
  turnCount: number;
}

// `codex exec --json` emits one JSON object per line:
//   {"type":"thread.started", ...}
//   {"type":"turn.started"}
//   {"type":"item.completed", ...}
//   {"type":"turn.completed","usage":{"input_tokens":N,"cached_input_tokens":N,
//                                     "output_tokens":N,"reasoning_output_tokens":N}}
//   {"type":"error","message":"..."}
//   {"type":"turn.failed","error":{"message":"..."}}
// Non-JSON lines (stack traces, info text) are ignored.
function* codexEvents(stdout: string): Generator<Record<string, unknown>> {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    yield event;
  }
}

// We aggregate usage across all `turn.completed` events (a single exec can run
// multiple turns when the agent re-prompts itself) and count turn.started for
// the turnCount.
export function parseCodexJsonlEvents(stdout: string): CodexTelemetry {
  const telemetry: CodexTelemetry = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    tokensUsed: 0,
    turnCount: 0,
  };

  for (const event of codexEvents(stdout)) {
    if (event.type === "turn.started") {
      telemetry.turnCount++;
      continue;
    }

    if (event.type === "turn.completed") {
      const usage = (event.usage ?? {}) as Record<string, unknown>;
      telemetry.inputTokens += numberOr(usage.input_tokens, 0);
      telemetry.outputTokens +=
        numberOr(usage.output_tokens, 0) +
        numberOr(usage.reasoning_output_tokens, 0);
      telemetry.cacheReadInputTokens += numberOr(usage.cached_input_tokens, 0);
    }
  }

  telemetry.tokensUsed = telemetry.inputTokens + telemetry.outputTokens;
  return telemetry;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Why a run failed, or null when no event says it. An `error` event can be a
 * reconnect that worked, so `turn.failed` wins. A warning is an item, not one
 * of these two events.
 */
function codexFailureMessage(stdout: string): string | null {
  let turnFailed: string | null = null;
  let lastError: string | null = null;
  for (const event of codexEvents(stdout)) {
    if (event.type === "turn.failed") turnFailed = messageOf(event.error) ?? turnFailed;
    else if (event.type === "error") lastError = messageOf(event) ?? lastError;
  }
  return turnFailed ?? lastError;
}

function messageOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("message" in value)) return null;
  return typeof value.message === "string" && value.message ? value.message : null;
}

const MODEL_REFUSED = /model is not supported when using Codex/;

/** The account that Codex is signed in to cannot use the model. */
export class CodexModelRefusedError extends Error {
  readonly publicMessage: string;

  /** Without a model from Settings or the environment, Codex chooses. */
  constructor(message: string, configured: string | undefined) {
    super(message);
    this.name = "CodexModelRefusedError";
    let model = "its default model";
    if (configured) {
      model = CLI_MODEL_NAME.test(configured) ? `the model "${configured}"` : "the configured model";
    }
    // `PUBLIC_REASON_FORMS` in domain-failure.ts knows this text.
    this.publicMessage = `Codex refused ${model} on this account. Choose a different model in Settings → Integrations.`;
  }
}

const CODEX_CLI_FALLBACK_PATHS = [
  "/Applications/Codex.app/Contents/Resources/codex",
  join(homedir(), ".local/bin/codex"),
  "/opt/homebrew/bin/codex",
  "/usr/local/bin/codex",
];

function resolveCodexCliPath(): string {
  const configured = validateEnv().CODEX_CLI_PATH;
  if (configured) {
    if (existsSync(configured)) return configured;
    // A stale CODEX_CLI_PATH (e.g. pointing at an uninstalled Codex.app) must
    // not be spawned blindly — that fails with ENOENT and the audit never
    // starts. Warn and fall through to discovery instead.
    log.warn(
      "[Codex CLI] CODEX_CLI_PATH is set but the file does not exist; falling back to discovery",
      { configured }
    );
  }
  return CODEX_CLI_FALLBACK_PATHS.find((path) => existsSync(path)) ?? "codex";
}

/**
 * The `-c` overrides that keep the audited repo from configuring Codex. The
 * repo is untrusted input, so it is marked untrusted, never trusted: `--trust`
 * does the opposite. The operator's own config still loads; these win over it.
 */
function repoIsolationOverrides(realRepo: string): string[] {
  return [
    // No AGENTS.md from the repo as instructions. The file stays readable.
    "-c",
    "project_doc_max_bytes=0",
    // The model's shell commands get the core variables only, not this env.
    "-c",
    "shell_environment_policy.inherit=core",
    "-c",
    "skills.include_instructions=false",
    // Argv, no shell: the JSON quotes are TOML's, not a shell's.
    "-c",
    `projects={${JSON.stringify(realRepo)}={trust_level="untrusted"}}`,
  ];
}

/** Never throws: a dir left behind is a warning, not a failed audit call. */
async function removeOutputDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    log.warn("[CodexCLI] failed to remove the temp output dir", {
      dir,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function sendPromptViaCodexCli(
  systemPrompt: string,
  userContent: string,
  repoPath: string,
  options?: { model?: string; timeoutMs?: number; reasoningEffort?: string; signal?: AbortSignal }
): Promise<ClaudeResponse> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(
      new AuditCanceledError("Codex CLI call canceled before start")
    );
  }

  const prompt = `${systemPrompt}\n\n${userContent}`;
  const cliPath = resolveCodexCliPath();
  const env = validateEnv();
  // No fallback name here: a model that is retired later would fail every call.
  // Unset, Codex uses the model of its own config, or its own default.
  const selected = options?.model ?? cliFallback("codex_cli", env).model;
  const configuredModel = selected === CODEX_DEFAULT_MODEL ? undefined : selected;
  if (configuredModel !== undefined && !CLI_MODEL_NAME.test(configuredModel)) {
    throw new Error("Invalid Codex CLI model");
  }
  const model = configuredModel ?? "default";
  // Callers (e.g. quality-gate classifications) can request a lighter reasoning
  // effort to keep per-call latency down; audits use the env default ("high").
  const reasoningEffort =
    options?.reasoningEffort || env.CODEX_CLI_REASONING_EFFORT || "high";
  const timeoutMs = options?.timeoutMs ?? 900_000;
  const start = Date.now();
  // The untrusted mark is keyed by path: resolve symlinks first, and run the
  // CLI in that same directory, so the mark names where Codex works.
  const realRepo = await realpath(repoPath);
  const outputDir = await mkdtemp(join(tmpdir(), "vibeaudit-codex-"));
  const outputPath = join(outputDir, "last-message.md");

  // A cancel can land during the awaits above, before the abort listener
  // exists. Nothing runs yet, so spawn nothing. From here to the listener the
  // code is synchronous: no later cancel can slip through.
  if (signal?.aborted) {
    await removeOutputDir(outputDir);
    throw new AuditCanceledError("Codex CLI call canceled before start");
  }

  log.apiCall("Codex CLI", "exec", {
    cliPath,
    model,
    reasoningEffort,
    repoPath,
    promptLength: prompt.length,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    const args = [
      "exec",
      "--cd",
      realRepo,
      "--sandbox",
      "read-only",
      ...(configuredModel ? ["--model", configuredModel] : []),
      "--config",
      `model_reasoning_effort="${reasoningEffort}"`,
      ...repoIsolationOverrides(realRepo),
      "--color",
      "never",
      "--ephemeral",
      "--skip-git-repo-check",
      "--json",
      "--output-last-message",
      outputPath,
      "-",
    ];

    // The env is an allowlist: the worker's secrets stay out of a process the
    // audited repo can steer.
    const handle = spawnCliProcess(cliPath, args, {
      cwd: realRepo,
      env: buildCliEnv("codex"),
      stdin: prompt,
    });

    // A stopped group can still write until the last tool exits.
    const removeOutputDirAfterExit = () => {
      void handle.finished.then(() => removeOutputDir(outputDir));
    };

    const timer = setTimeout(() => {
      // A cap violation can be waiting for the CLI to exit.
      if (settled || handle.stop) return;
      settled = true;
      // SIGTERM to the group, SIGKILL after the grace period: a wedged CLI
      // must not outlive the call that timed it out.
      signal?.removeEventListener("abort", onAbort);
      handle.terminate("timeout");
      removeOutputDirAfterExit();
      void handle.finished.then(() => reject(new Error(`Codex CLI timeout after ${timeoutMs}ms`)));
    }, timeoutMs);

    // Same contract as the claude CLI path — a canceled run must kill
    // its subprocess, not wait politely for it to finish work nobody will read.
    const onAbort = () => {
      if (settled || handle.stop) return;
      settled = true;
      clearTimeout(timer);
      handle.terminate("cancel");
      removeOutputDirAfterExit();
      void handle.finished.then(() => reject(new AuditCanceledError("Codex CLI call canceled")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const onOutput = async ({ code, stdout, stderrTail }: CliProcessOutput) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;

      const durationMs = Date.now() - start;

      // Subprocess stderr can echo env/keys; the tail comes already masked.
      if (stderrTail) {
        log.warn("[CodexCLI] stderr output", { stderr: stderrTail.slice(0, 500) });
      }

      try {
        // On failure stdout is a JSONL event stream. Only an actual last
        // message file can count as a usable report after a non-zero exit.
        const output = await readFile(outputPath, "utf-8").catch(() => code === 0 ? stdout : "");

        if (code !== 0 && output.length <= 200) {
          // stdout is the model's audit output — it can echo repo secrets too.
          // Scrub the whole thing, THEN slice: slicing first could cut a secret
          // so its pattern no longer matches and the prefix leaks.
          const scrubbedStdout = scrubSecretsFromText(stdout).slice(0, 600);
          // stderr always holds warnings, so the failure event comes first.
          const failure = scrubSecretsFromText(codexFailureMessage(stdout) ?? "").slice(0, 500);
          const message = `Codex CLI exited with code ${code}: ${
            failure || stderrTail.slice(0, 200) || scrubbedStdout.slice(0, 200)
          }`;
          const error = MODEL_REFUSED.test(failure)
            ? new CodexModelRefusedError(message, configuredModel)
            : new Error(message);
          log.apiError("Codex CLI", "exec", error, {
            code,
            failure,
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

        const telemetry = parseCodexJsonlEvents(stdout);

        log.apiCall("Codex CLI", "exec completed", {
          outputLength: output.length,
          durationMs,
          turnCount: telemetry.turnCount,
          tokensUsed: telemetry.tokensUsed,
          inputTokens: telemetry.inputTokens,
          outputTokens: telemetry.outputTokens,
          cacheReadInputTokens: telemetry.cacheReadInputTokens,
        });

        resolve({
          content: output,
          tokensUsed: telemetry.tokensUsed,
          inputTokens: telemetry.inputTokens,
          outputTokens: telemetry.outputTokens,
          model: `codex:${model}`,
          durationMs,
          turnCount: telemetry.turnCount > 0 ? telemetry.turnCount : undefined,
          cacheReadInputTokens:
            telemetry.cacheReadInputTokens > 0
              ? telemetry.cacheReadInputTokens
              : undefined,
          // Never `complete`: no field or event of Codex is a verified end
          // signal, so the report must prove its own end.
          completion:
            output.trim() === ""
              ? { state: "interrupted", reason: "empty_answer" }
              : { state: "unknown" },
        });
      } catch (error) {
        log.apiError("Codex CLI", "exec", error);
        reject(error);
      } finally {
        // After the read. The CLI has exited by now.
        removeOutputDirAfterExit();
      }
    };

    // The CLI did not start, closed its stdin early, or passed the stdout cap.
    const onOutputError = (error: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      removeOutputDirAfterExit();
      log.apiError("Codex CLI", "exec", error);
      reject(error);
    };

    // `reject` as the last step: an error thrown while the output is read must
    // end the call, not leave it open.
    handle.output.finally(() => handle.finished).then(onOutput, onOutputError).catch(reject);
  });
}
