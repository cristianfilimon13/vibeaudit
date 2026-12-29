# Audit Engines

VibeAudit has five persisted engine values (`AUDIT_ENGINES`).

| Engine value | Display label | Runtime path | Credential source | Cost consequence |
|---|---|---|---|---|
| `claude_sdk` | Legacy Messages Tool Loop | Custom tool-use loop over Anthropic Messages API | Instance `ANTHROPIC_API_KEY`, or the user's BYOK key when the project uses BYOK | Anthropic API spend. Instance-key runs count against the project cap; BYOK runs use the user's key and show a notional cost. |
| `claude_api` | Claude API | Direct Anthropic Messages API client | Instance `ANTHROPIC_API_KEY`, or the user's BYOK key when the project uses BYOK | Anthropic API spend. Instance-key runs count against the project cap; BYOK runs use the user's key and show a notional cost. |
| `claude_cli` | Claude CLI | Local Claude CLI subprocess | The account the Claude CLI is logged in to | No API key and no Anthropic API credits for audit or quality calls. Never capped. |
| `codex_cli` | Codex CLI | Local Codex CLI subprocess | The account the Codex CLI is logged in to | No API key. Tokens and duration are recorded, no dollar cost. Never capped. |
| `openrouter` | OpenRouter | OpenRouter chat completions (`src/lib/audit/openrouter-client.ts`) | Instance `OPENROUTER_API_KEY` (BYOK does not apply) | OpenRouter spend. Always counts against the project cap. |

`isPlatformBilledEngine()` (`src/lib/audit/engine-helpers.ts`) is true for `claude_sdk`, `claude_api` and `openrouter`: the engines that can spend the instance's key and are therefore capped.

Canonical sources:

- Engine enum: `prisma/schema.prisma` (`AuditEngine`) and `src/lib/audit/engine-helpers.ts`.
- OpenRouter model allow-list: `src/lib/audit/openrouter-models.ts` (the chosen model is stored on `AuditRun.engineModel`).
- Display labels: `src/lib/audit/engine-labels.ts`.
- Backend resolution: `src/lib/audit/backend.ts`.
- Audit runner routing: `src/lib/audit/runner.ts`.
- Quality routing: `src/lib/audit/quality-llm.ts`.

## Configuration

Super-admins set the instance default in **Settings → Integrations → Audit engine**. The card saves `audit.engine` in `AppSetting`. Choose **Use fallback** to remove it. The card identifies any missing instance API key before you save.

Resolution order:

1. A valid per-run or admin-selected engine override, when the route permits it.
2. Persisted `AppSetting` value for `audit.engine`.
3. Environment fallback from `AUDIT_USE_CLI`.
4. Auto default: `claude_cli`.

When no engine is selected, `AUDIT_USE_CLI=false` picks `claude_sdk`. Both `true` and an unset variable pick `claude_cli`.

### CLI models

Each CLI reads its own saved value first. Clear the field and save to restore the environment value. The server logs an unreadable setting and uses the same fallback.

| Engine | Saved key | Environment | Default |
|---|---|---|---|
| Claude CLI | `audit.claude_cli.model` | `CLAUDE_CLI_MODEL` | `sonnet` |
| Codex CLI | `audit.codex_cli.model` | `CODEX_CLI_MODEL` | Codex configuration, then the CLI default |

Use up to 100 characters, starting with an ASCII letter or number. The remaining characters can also include `.`, `_`, `:`, `/`, brackets and hyphens. For example, `opus[1m]` is valid. Super-admins can also send a partial update to `POST /api/admin/audit-backend`. Set `engine` to `null` or `claudeModel` or `codexModel` to an empty string to remove that override. Omitted fields stay unchanged.

Changes apply to the next launch without restarting the web app or worker. A new run stores its selection in `AuditRun.engineModel` for resuming, reviewing and re-checking. Switching engines for a domain re-audit selects the new engine's own model. Older CLI runs with a null model use the current setting. For Codex, `@default` records the choice to omit `--model`. The UI shows **Codex default** because Codex can choose the underlying model itself.

Save before using **Test**. The web app runs one short prompt in an empty temporary directory with a 45-second timeout and the email test's rate limit. The test needs the same CLI login as the worker. The supplied Docker setup shares the CLI binaries and mounts the login directories in both services. Test reports the model Claude returns or the selection Codex accepted.

## Prerequisites

| Engine | Required setup |
|---|---|
| `claude_sdk` | `ANTHROPIC_API_KEY` for managed runs, or an active project BYOK key. Optional tuning: `AUDIT_MODEL`, `AUDIT_SDK_CONCURRENCY`, `AUDIT_SDK_MAX_TURNS`. |
| `claude_api` | `ANTHROPIC_API_KEY` for managed runs, or an active project BYOK key. Optional tuning: `AUDIT_MODEL`. |
| `claude_cli` | Claude CLI binary on `PATH` or `CLAUDE_CLI_PATH`; authenticated local Claude session. Optional tuning: `CLAUDE_CLI_MODEL`, `CLAUDE_CLI_MAX_TURNS`, `CLAUDE_CONFIG_DIR`. |
| `codex_cli` | Codex CLI binary on `PATH` or `CODEX_CLI_PATH`; authenticated local Codex session. Optional tuning: `CODEX_CLI_MODEL` (unset: the model in the Codex config, then Codex's own default; the usage then shows `codex:default`), `CODEX_CLI_REASONING_EFFORT`. |
| `openrouter` | `OPENROUTER_API_KEY`. Optional tuning: `AUDIT_SDK_MAX_TURNS` (shared with `claude_sdk`). Each domain call has a fixed 60-min deadline (`AUDIT_SDK_GLOBAL_TIMEOUT_MS` in `src/lib/watchdog-constants.ts`). The loop checks it between turns, so the turn in flight (up to 5 min, with retries) can end after it. |

BYOK is per project. It needs only a saved Anthropic key on the user's account. When `Project.useByok = true`, the Anthropic engines (`claude_sdk`, `claude_api`) use the decrypted user key. CLI engines ignore BYOK, because they run on the account the CLI is logged in to. OpenRouter always uses the instance key.

## Quality Routing

Refinement reviewer, reconcile semantic matching, and rescan-style quality checks route through `sendQualityPrompt` in `src/lib/audit/quality-llm.ts`.

- For `claude_cli`, quality calls use `sendPromptViaCli` with the cloned repo as `cwd`.
- For `codex_cli`, quality calls use `sendPromptViaCodexCli` with low reasoning.
- For `openrouter`, quality calls use `sendOpenRouterCompletion` at temperature 0.
- For `claude_sdk` and `claude_api`, quality calls use `sendPrompt` with `AUDIT_QUALITY_MODEL` (default `claude-sonnet-4-6`) and an explicit timeout.
- For BYOK API-path runs, callers must pass the decrypted user key; `sendQualityPrompt` throws if `keySource: "byok"` arrives without `apiKey`.

So CLI audits need no Anthropic credits, and the reviewer and reconciliation behave the same on every engine.

## End of an answer

An audit answer can stop before the report is complete. Each adapter reports how the answer ended in `ClaudeResponse.completion`: `complete`, `interrupted` with a reason, or `unknown`. `runDomain` refuses an interrupted answer. With `unknown`, the report must prove its own end with `## Coverage` as its last section ([ADR-47](decisions/ADR-47-domain-certified-only-with-proof-of-a-complete-answer.md)). The quality calls ignore the field.

| Engine | `complete` | `interrupted` | `unknown` |
|---|---|---|---|
| `claude_api` | `end_turn`, `stop_sequence` | `max_tokens`, `model_context_window_exceeded`, `refusal`, `tool_use`, `pause_turn`; no text | Any other stop reason, or none |
| `claude_sdk` | The same, on the last turn | The same, on the last turn, except `tool_use`, which starts the next turn; the turn limit; no text in any turn | Any other stop reason, or none; `end_turn` or `stop_sequence` with an empty last turn after text from an earlier turn |
| `claude_cli` | The same, from the `stop_reason` of the JSON envelope | The same; the turn limit; no output, or an envelope with an empty `result` | Any other stop reason, or none; output with no envelope, or an envelope with no `result` |
| `codex_cli` | Never | An empty last message | Everything else, also a non-zero exit with text |
| `openrouter` | `stop` with text in the last turn | `content_filter`, `error`; `tool_calls` with no tool call, `function_call`; the turn limit | Any other `finish_reason`, or none; `stop` with an empty last turn after text from an earlier turn |

An answer with no text gets the reason `empty_answer` only when the engine reports no interruption of its own. On the Claude engines, a refusal with no text stays a refusal.

Some failures throw and give no signal. OpenRouter throws on `length`. It also throws when the last turn asks for no tool and no turn has text. A run that uses all its turns on tools does not throw: it reports the turn limit. Both CLI adapters throw on a non-zero exit with 200 characters of output or less. The Claude CLI adapter also throws on an envelope with `is_error`.

**A new engine maps its stop reasons before it runs audits.** Add its row here and its cases to `tests/db/audit/engine-completion-matrix.test.ts`. A value that nobody mapped is `unknown`, never `complete`.

Not verified against a real answer:

- Codex: which event or field reports a cut answer. For this reason the adapter never sends `complete`. A failed answer is verified on codex-cli 0.178.0: a refused model ends with a `turn.failed` event on stdout and exit code 1. The adapter puts the message of that event in the error, before stderr, because the warnings of a healthy setup always fill stderr.
- Claude CLI: the real values of `stop_reason` and `terminal_reason` in the JSON envelope.
- OpenRouter: the `finish_reason` values come from its [documentation](https://openrouter.ai/docs/api/reference/overview), and the installed OpenAI types do not list `error`.

The Anthropic values come from its [list of stop reasons](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons). That list also has `schema_enforcement_failed`, for structured outputs. The audits do not use structured outputs, so the value is not mapped and counts as `unknown`.

## CLI process environment

The Claude and Codex CLIs run inside the audited repo, and the repo is untrusted input. Both CLIs start through `spawnCliProcess` (`src/lib/audit/cli-process.ts`), with an env that `buildCliEnv` builds from an allowlist. Nothing else from the worker env reaches the CLI: no `DATABASE_URL`, no `AUTH_SECRET`, no API or encryption key.

The allowlist. A variable goes in only when the worker env sets it:

- base: `PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`;
- proxy and CA: `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` (and the same four in lowercase), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`;
- Claude: `ANTHROPIC_API_KEY` always set to `""`, so the CLI runs on its login and never on the instance key; `CLAUDE_CONFIG_DIR` when set; `USE_BUILTIN_RIPGREP`, `DISABLE_AUTOUPDATER`;
- Codex: `CODEX_HOME` when set; `CODEX_CA_CERTIFICATE`.

`AUDIT_CLI_ENV_PASSTHROUGH` adds more names, comma-separated, for both CLIs. Use it for a login the allowlist does not cover, for example Bedrock (`CLAUDE_CODE_USE_BEDROCK,AWS_REGION,AWS_PROFILE`) or Vertex. The worker refuses to start when a passthrough name is one of the app's own settings (any key of the env schema in `src/lib/env.ts`, such as `DATABASE_URL` or `AUTH_SECRET`). The startup error names the variable.

The Claude CLI also gets two flags that keep the repo's own config out:

- `--setting-sources user`: the CLI reads only the user-level settings (the login). A `.claude/settings.json` in the audited repo cannot add hooks, permissions or MCP servers.
- `--strict-mcp-config`, with no `--mcp-config`: the CLI loads no MCP server at all.

The Codex CLI (`codex exec`) gets four `-c` overrides that keep the repo's own config out:

- `project_doc_max_bytes=0`: Codex loads no `AGENTS.md` from the repo as instructions. The file stays readable with the CLI's tools.
- `shell_environment_policy.inherit=core`: a shell command of the model gets only the core variables, not the env of the Codex process.
- `skills.include_instructions=false`: skill instructions stay out of the prompt, so a skill in the repo does not instruct the model.
- `projects={"<repo realpath>"={trust_level="untrusted"}}`: the repo is marked untrusted. The key is the repo's realpath (symlinks resolved), and the CLI runs in that same directory (`--cd` and the working directory).

The client never passes `--trust`: it marks the repo trusted, the opposite of what an audit needs. `CODEX_HOME` points the CLI at its login and its user config; unset, the CLI uses `~/.codex`. The operator's config there still loads, and the four overrides win over it. The temp directory for the CLI's last message (`--output-last-message`) is removed only after the CLI exits, also after a timeout or a cancel.

A timeout or a cancel sends SIGTERM to the CLI's process group, then SIGKILL to the group at the end of `CLI_KILL_GRACE_MS` (5 s, `src/lib/audit/cancellation.ts`). The SIGKILL goes also when the CLI has already exited, because a tool it forked can ignore SIGTERM. On SIGINT, SIGTERM or SIGHUP the worker closes its BullMQ workers with force (`shutdownWorkers`, `src/lib/queue/worker-shutdown.ts`) and exits; the exit kills every CLI process group still running, and the watchdog re-queues the interrupted run. The Next server spawns CLIs from API routes too: on SIGINT, SIGTERM or SIGHUP it kills every live CLI group before it stops (`killCliGroupsOnSignals`, installed from `src/instrumentation.ts`).

## Operational Notes

- `claude_sdk` is not the official Anthropic Agent SDK. It is VibeAudit's legacy Messages API tool loop; the persisted value remains for compatibility.
- CLI prompt generation stays serial, because each CLI engine runs on one logged-in local session. API/SDK prompt generation may use `PROMPT_GEN_CONCURRENCY`.
- Prompt generation and phase detection run on the run's engine and model (`sendPlainPrompt`, `src/lib/audit/engine-dispatch.ts`). A managed run on a platform-billed engine passes the cap and writes ledger rows (ADR-12).
- `codex_cli` carries tokens and duration, but no dollar cost. Do not force it through Anthropic pricing tables.
- If an Anthropic engine is selected without `ANTHROPIC_API_KEY` and the run is not BYOK, backend resolution fails fast with "Claude API/SDK engine selected but ANTHROPIC_API_KEY is missing." The OpenRouter equivalent is "OpenRouter engine selected but OPENROUTER_API_KEY is missing."
