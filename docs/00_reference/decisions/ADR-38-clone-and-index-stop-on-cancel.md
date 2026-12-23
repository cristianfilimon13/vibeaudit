# ADR-38 — Clone and graph-index steps stop on cancel

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** [ADR-10](ADR-10-canceled-run-is-terminal.md) on cancellation during cloning and indexing.

## Context

Under the original ADR-10 rule, cancellation reached the audit worker while a clone or graph build could continue for minutes. Each queue served one job at a time, so the next project waited too. A late error could mark the project as failed and send an email even though the user had canceled the run. This affected both preparation workers and the runner's Git fetch (CAN-04, CAN-07 and N-01).

## Decision

- When the job carries a run id, the repo-clone and graph-index workers own one cancellation watcher (`watchRunCancellation`), like the audit worker.
- The watcher interrupts Git operations, filesystem builds and the indexer. The entire indexing step also has a 20-minute deadline independent of its heartbeat.
- The runner passes the cancellation signal through `fetchLatestForProject` to the checkout operations.
- A canceled run stays `CANCELED`. For jobs tied to a run, the workers record a preparation failure and send the failure email only if the run transitions to `FAILED`.

## Consequences

- Workers check for cancellation every 15 seconds. A process group that ignores SIGTERM receives SIGKILL after another 5 seconds. The worker still waits for the group to exit before releasing the working copy.
- A git process can die in the middle of a write. The cleanup of a partial directory must run on the abort path too.

## Detail

See [cancellation by phase](../RUN-LIFECYCLE.md#cancel), [checkout ownership](ADR-43-project-and-checkout-locks.md) and `src/lib/audit/run-cancellation.ts`.
