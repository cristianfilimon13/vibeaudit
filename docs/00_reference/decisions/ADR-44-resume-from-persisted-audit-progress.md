# ADR-44 — Resume a redelivered audit from persisted progress

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

After a worker loses its project lock, the queue can deliver the original job again. Its payload can predate several paid domain results. Repeating the original work risks replacing a good result and charging for another call. Advancing too early can leave the last interrupted domain unfinished.

## Decision

Read the run again after acquiring both the project and run locks. The stored phase determines where work resumes, even when the job lacks a continuation flag.

- In `RUNNING`, keep live results with a refined or original grade and retry unfinished domains.
- In `PARSING`, compute the aggregate fields from stored results. Skip checkout preparation and model calls.
- In `REFINING` or `RECONCILING`, resume the corresponding phase. A terminal run stays closed.

## Consequences

Recovery preserves completed domain work. An interrupted call can still incur usage before its grade is saved. A user who wants to retry a failed audit starts a new run and keeps the previous report.

## Detail

See the [audit lifecycle](../RUN-LIFECYCLE.md#walkthrough), `src/lib/queue/audit-worker.ts` and `src/lib/audit/runner.ts`.
