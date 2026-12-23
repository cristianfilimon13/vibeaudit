# ADR-12 — Prompt generation runs and bills on the run engine

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

Prompt generation and phase detection chose their client with a ternary: the CLI engines went to their CLI and everything else to Anthropic. On the `openrouter` engine they spent the instance's Anthropic key, with no cap check and no ledger row. No enqueuer set the job's engine field, so the worker fell back to the instance default.

## Decision

- One exhaustive `switch` on `AuditEngine` picks the client: `sendPlainPrompt` (`src/lib/audit/engine-dispatch.ts`). The `default` branch is typed `never` and throws.
- The `openrouter` branch calls OpenRouter on the run's `engineModel`.
- The worker reads `engine`, `engineModel` and `keySource` from the `AuditRun` row through the job's run id. The job's own engine field stays only for jobs without a run.
- Cap check and ledger row apply when `isPlatformBilledEngine(engine)` and the key source is `managed`. The OpenRouter estimate uses `computeOpenRouterCost` on the prompt-generation P90 tokens.
- Phase detection uses the run's engine, model and key source. A platform-paid detection writes a ledger row; the resolved key decides, not the caller's key source. Detection has no cap check of its own: it is one small call per run.

## Consequences

- Every platform-paid dollar of prompt generation passes the cap and lands in the ledger.
- The estimate shows OpenRouter prices for an OpenRouter run.
- Adding an engine fails the build until `sendPlainPrompt` has a branch for it. `sendQualityPrompt` is still an `if` chain and gets no such check.
- The run row is the single source of the engine. A job field that disagrees with it is ignored.

## Detail

Engines and billing: `docs/00_reference/ENGINES.md`.
