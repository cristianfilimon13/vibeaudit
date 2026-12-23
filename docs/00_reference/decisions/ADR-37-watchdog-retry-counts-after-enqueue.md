# ADR-37 — A watchdog retry counts only after its job is on the queue

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

The watchdog incremented `AuditRun.retryCount`, then put the run back on its queue, then cleared the stale snapshot. Nothing caught an error around the enqueue. A failed enqueue had three effects: the retry was spent, the error stopped the scan for every run after it, and the snapshot stayed, so the next scan spent one more retry. A project with a disconnected source (`SourceDisconnectedError`) failed the same way on every scan until its retries ran out. Each query also took only the 100 oldest candidates, so 100 queued runs that the scan skips hid every newer run.

## Decision

- The watchdog enqueues first, with a deterministic job id for retry `n` (`retryCount + 1`), on every phase queue. A second enqueue of the same retry is a no-op.
- It advances `retryCount` only if the run is still live, in the same phase and at `n − 1`. Only the scan that advances the counter clears the matching snapshot after enqueue.
- A failed enqueue spends no retry. The snapshot stays, and the next scan tries the same job id again.
- A permanent refusal (`SourceDisconnectedError`) moves the run to `FAILED` at once, with the phase as `failedPhase`.
- Each run has its own try/catch. An error on one run never stops the scan.
- The scan pages through all candidates (keyset on `updatedAt`, `id`), not only the first 100.

## Consequences

- Redis down for a while costs no retries. The run is recovered when Redis is back.
- A crash between the enqueue and the increment gives one free retry. The job id stops a duplicate job.
- A disconnected project fails in one scan with a clear reason, not after three.
- A scan can take longer with a large backlog. Once a stale run needs a queue check, the scan shares one listing across all remaining runs.

## Detail

See the [recovery table](../RUN-LIFECYCLE.md#recovery-table) and `src/lib/queue/watchdog-worker.ts`.
