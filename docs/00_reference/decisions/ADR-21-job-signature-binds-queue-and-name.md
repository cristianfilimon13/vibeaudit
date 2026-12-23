# ADR-21 — A job signature binds the queue and the job name; job data counts only after verification

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

Every BullMQ job carries `__sig`, an HMAC-SHA256 over the canonical JSON of its data. The signature covered the data only. Three queues take the same payload shape (`{ projectId, auditRunId }`), so a signed payload copied from one queue was valid on another. The check decoded `__sig` as hex without a format check, so a valid signature followed by other characters passed. A nested `__sig` key was left out of the signed bytes. Outside production, a failed env validation fell back to a public constant as the secret.

Three readers used job data without a check. The dead-letter handler marked the run named in the data as `FAILED`. The pending-job check let a job that named a run stop the watchdog recovery of that run. The at-rest step of the graph index counted a job that named a project as an index step that still runs, so the project stayed `INDEXING`. A wrong run id matches no row, but someone who can write to Redis can also read a real run id from the jobs that are there.

## Decision

- The signed bytes are the canonical JSON of the envelope `{ queue, name, data }`: the queue name, the job name and the data.
- `__sig` must be exactly 64 lowercase hex characters. The format check runs before the decode.
- Only the top-level `__sig` is left out of the signed bytes.
- The public fallback secret exists only under `NODE_ENV=test`. In development and in production an env error goes up.
- In development an unset `QUEUE_SIGNING_SECRET` takes the schema default. That default is the same public value. Production refuses it.
- Job data counts only after the signature verifies, or when enforcement is off. This applies to every reader: the workers, the dead-letter handler, the pending-job check of the watchdog, the cancel sweep and the at-rest step of the graph index. The cancel sweep still removes a job that names the run, but it does not use the other fields of an unverified job.
- All readers use one verify function, which takes the whole job.
- The signature has no issued-at time. The template of a repeatable job is signed once and runs for months.
- There is no period with two accepted formats.

## Consequences

- The upgrade needs the maintenance window in SELF-HOSTING: the old version empties the queues first. A job signed before this change that is still queued is refused after the upgrade. The dead-letter handler does not touch its run. The watchdog puts the run back on the queue with a new signature after its stale window. That costs one of the three recoveries. A run with no recovery left ends `FAILED` (`Watchdog: max retries exceeded`). A job outside an audit run in progress has no watchdog: a clone, an index or a prompt step without a run, and a single-domain re-audit, are refused and not retried. SELF-HOSTING → Signed queue jobs gives the steps for both cases.
- A different signing secret on web and worker no longer marks runs `FAILED` at once. The runs start late, because the watchdog signs with the worker secret, while they have a recovery left. The jobs outside a run never start. Each refused job fails with the error `queue_job_unsigned`, and the dead-letter handler logs `dlq_job_landed` with `signatureValid: false`.
- A rotation of `QUEUE_SIGNING_SECRET` with jobs in the queue delays those runs, within the same recovery limit, and drops the jobs outside a run. Before, it failed them.
- A signed job can still be replayed on the same queue, under the same name, while the secret is the same. The owner accepted this limit on 2026-12-09.
- A new queue or a new reader of job data must use the same verify function. Routing on the job name becomes safe to add.

## Detail

The code: `src/lib/queue/signing.ts`, `src/lib/queue/dead-letter.ts`, `src/lib/queue/run-jobs.ts` and `src/lib/queue/project-at-rest.ts`.
