# ADR-36 — Every paid model call leaves exactly one ledger row

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

The project cap and the operator's bill both read `ApiUsage`. Five gaps let a paid call leave no row, or a row in the wrong place:

- `recordUsage` computed the cost outside its try, so a pricing error reached the caller before the dead-letter queue could park the row.
- OpenRouter pricing ran after the paid call and could throw for an unknown model or a Redis error, so the caller discarded a paid answer.
- A failed OpenRouter attempt with paid tokens (`OpenRouterLoopError.partialResult`) was never recorded.
- The dead-letter queue (`usage:dlq`) popped a row before it wrote it, had no attempt counter, and had no call time: a drained row took the drain time and could fall into the next 30-day cycle.
- When the database and Redis failed together, the row was gone; the log line held only the user and the kind.

## Decision

- A pricing error never loses a row and never discards a paid answer. The cost falls back to the conservative price (the Opus fallback in `usage/pricing.ts`), the row carries `metadata.pricingFallback: true`, and the app logs a warning. The answer is used.
- `recordUsage` gives each row its `id` and its `createdAt` (the time of the call) before the first write. A parked row keeps both, so a replay writes the same row and a duplicate fails on the primary key, which counts as already written.
- Every paid attempt has its own row, including a failed attempt with paid tokens (`lostWork`), on every engine.
- The drain moves a row atomically to a processing list, writes it, then removes it. At start, it moves the rows left in processing by a crash back to the queue.
- A parked row has an attempt counter. After 5 failed drains, the row moves to a dead list and the app logs an error. Nothing deletes the dead list automatically.
- Parking a row logs the full row once. A push to Redis has a 5 s deadline; on failure the app logs the full row as an error, so the operator can insert it by hand.

## Consequences

- The cap and the bill see every paid call. A pricing gap over-counts, except for a model priced above the Opus fallback: that one is under-counted.
- A row in the dead list needs an operator. The log line says which row and why.
- The queue is only as durable as Redis. No compose file in the repo turns on AOF, so the full-row log line is the second copy.
- Old parked rows (no id, no time) drain once with a new id and the drain time.

## Detail

Ledger and cap rules: `docs/00_reference/BUSINESS_RULES.md`. The code: `src/lib/usage/record.ts`, `src/lib/usage/dlq.ts`, `src/lib/usage/pricing.ts`, `src/lib/audit/openrouter-pricing.ts`.
