# ADR-10 — A canceled run is terminal: no writes, no failure side effects

- **Status:** Accepted. Amended by ADR-38 (clone and graph-index steps stop on cancel).
- **Date:** 2026-12-05

## Context

A cancel set the run to `CANCELED`, but only some phases watched for it. Prompt generation, refinement and reconcile kept running and spending. When a late step failed, the worker moved the canceled run on: a heartbeat touched it, refinement wrote grades, and the failure path sent a "run failed" email and a dead-letter entry for a run the user had stopped.

## Decision

- The audit worker owns one cancellation watcher for the whole job. Its signal reaches every phase: phase detection, checklist preparation, running, parsing, refinement and reconcile. The prompt-generation worker owns one when its job carries a run id.
- Every catch that swallows per-unit errors rethrows a cancel. `rethrowIfCanceled` rethrows when `isAuditCanceledError(error)` or the job's `signal.aborted` is true: an aborted API call can leave as its transport's own error (a rescan's aborted fetch throws a `DOMException`).
- `run-heartbeat` writes on any run that is not `CANCELED` or `FAILED` (`WRITE_CLOSED_STATUSES`): a `COMPLETED` run being re-scored stays writable. The graph-index heartbeat writes only while the run is active.
- Refinement and reconcile persist nothing on a `CANCELED` or `FAILED` run. The run-row write inside the transaction is a conditional `updateMany`; zero rows rolls the transaction back. A `COMPLETED` run stays writable for re-runs.
- Failure side effects (failure email, dead-letter, `promptGenerationStatus: FAILED`) fire only when the run really is `FAILED`. The email sender checks the status again. A prompt-generation job without a run has no run to check: it keeps its failure path (`FAILED`, the email, the rethrow).
- A canceled prompt generation returns `promptGenerationStatus` to `PENDING`. A preparation worker that stops on cancel leaves the project in a resting repo status.
- Under [ADR-38](ADR-38-clone-and-index-stop-on-cancel.md), the clone and graph-index workers also interrupt work in progress when the associated run is canceled.

## Consequences

- The user sees `CANCELED` and nothing else: no failure email, no late grade change.
- A cancel frees the worker within the 15 s poll plus the 5 s kill grace, not instantly.
- A new phase must take the job's signal and respect the guard, or it reopens the gap.
- Cleanup waits for the worker's child processes to stop before another operation can use the working copy.

## Detail

Run statuses and transitions: `docs/00_reference/RUN-LIFECYCLE.md`. The transition helpers: `src/lib/audit/run-transitions.ts`.
