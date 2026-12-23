# ADR-31 — Model tool calls are bounded and run only when offered

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

On the `claude_sdk` and `openrouter` engines the app runs the model's tool calls itself: Read, LS, Grep, Glob and `query_graph`. The model reads the audited repository, so the repository can steer what it asks for. Five gaps:

- One turn ran every tool call at once, with no limit.
- Read loaded the whole file before it applied the offset and the limit.
- LS followed links and showed the size of the target.
- Without `rg`, Grep and Glob built a `RegExp` from the model's pattern. A backtracking pattern can block the worker.
- Dispatch accepted any known tool name, also a tool the request did not offer. OpenRouter always offered `query_graph`.

## Decision

- One turn runs at most 16 tool calls, 4 at a time. Each extra call gets a `tool_result` with `is_error`, so every `tool_use` has an answer.
- The app runs a tool call only when its name is in the tool list sent with that request. Any other name gets `is_error`.
- OpenRouter offers `query_graph` on the same condition as the SDK engine: the run has a graph.
- Read and the file-search helper check the size before they read. A file over 1 MiB gives `is_error` with its size.
- LS uses `lstat`. A link shows as a link, without a size.
- There is no regex fallback. Without `rg`, Grep and Glob give `is_error`. The Docker image installs `rg`; the development setup lists it.

## Consequences

- One turn has bounded memory, file descriptors and CPU, whatever the model asks for.
- The model cannot read a file over 1 MiB (a minified bundle, a lockfile, generated code). Such files are rarely the subject of an audit.
- A development machine without `rg` has no Grep and no Glob on these engines.

## Detail

Engine configuration: `docs/00_reference/ENGINES.md`. The code: `src/lib/audit/sdk-loop.ts`, `src/lib/audit/openrouter-loop.ts`, `src/lib/audit/tools/`.
