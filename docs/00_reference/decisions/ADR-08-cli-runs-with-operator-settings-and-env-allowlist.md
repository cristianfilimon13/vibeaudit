# ADR-08 — Audit CLIs run with operator settings only and an environment allowlist

- **Status:** Accepted
- **Date:** 2026-12-05
- **Amended by:** ADR-29 (working copies hold no symlinks), ADR-30 (capped output; the graph indexer uses the same spawn helper)

## Context

The `claude_cli` and `codex_cli` engines start a CLI process with the audited repository as its working directory. The audited repository is untrusted input. Claude Code loads `.claude/settings.json` from the working directory, and its command hooks run in `-p` mode without a trust prompt. Codex loads `AGENTS.md` as instructions, and a shell command of the model sees the environment of its parent. Both CLIs inherited the whole worker environment: the database URL, the auth secret and the encryption keys. One committed settings file could run code in the worker with all of them.

## Decision

- Every audit CLI starts through one shared spawn helper. No CLI client calls `spawn` with its own environment.
- The child environment is an explicit allowlist, never the full parent environment: the locale and user basics (`PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`), proxy and CA variables, and per CLI: `ANTHROPIC_API_KEY=""`, `CLAUDE_CONFIG_DIR` (only when the app config sets it), `USE_BUILTIN_RIPGREP` and `DISABLE_AUTOUPDATER` for Claude; `CODEX_HOME` and `CODEX_CA_CERTIFICATE` for Codex. `USER` is required: without it, the macOS Claude CLI cannot find its keychain login.
- An operator adds names with `AUDIT_CLI_ENV_PASSTHROUGH`. Startup refuses a name that the app's own env schema declares, and `POSTGRES_PASSWORD`, which reaches the app env with no schema entry.
- Claude gets `--setting-sources user` next to `--strict-mcp-config`. Repository settings and hooks do not load; the operator's user settings still load.
- Codex gets `-c project_doc_max_bytes=0`, `-c shell_environment_policy.inherit=core`, `-c skills.include_instructions=false` and an `untrusted` mark for the repository path. Never `--trust`.
- Rejected: `--bare` (it never reads the OAuth login), `--restricted` and `--safe-mode` (they drop the operator's own configuration), `--ignore-user-config` and `--ignore-rules` on Codex (same reason).
- The child leads its own process group (`detached: true`). Cancel and timeout send SIGTERM to the group, then SIGKILL to the group at the end of `CLI_KILL_GRACE_MS` (5 s), also when the child has already exited: a tool it forked can ignore SIGTERM. Exit is read from the `exit` event, never from `child.killed`. The worker's exit hook kills every live group; the worker handles SIGHUP like SIGINT and SIGTERM, so the hook runs when the terminal closes. The Next server kills every live group on SIGINT, SIGTERM and SIGHUP (`killCliGroupsOnSignals`, installed from `instrumentation.ts`).

## Consequences

- A committed hook, setting, MCP server or `AGENTS.md` in the audited repository does not run and does not instruct the model.
- The CLI process and the model's shell do not see the app's secrets.
- An operator whose CLI login needs other variables (Bedrock, Vertex, a custom proxy) must list them in the passthrough, or the CLI fails at the first call.
- The operator's user-level hooks still run in every audit call. This is intended.
- The read tools of the CLI still see every file the OS user can read. Confining them is a separate hardening decision. ADR-29 closes the path through the working copy: it holds no symlinks.
- A new CLI version can change flag names or defaults. The unit tests pin the arguments and the environment the app sends, but they mock the CLI, so they do not catch that change. Only a run of the real CLI does.
- The image pins the CLI versions. A version bump must rerun the canary: a repository hook must not run.

## Detail

Engine configuration: `docs/00_reference/ENGINES.md`. The spawn pattern this follows: `src/lib/checklist/opengrep/run.ts`.
