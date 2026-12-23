# ADR-27 — Persisted failure text is public; the raw detail goes to the log

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

When a phase fails, the workers and some routes write the error text to the database: `AuditRun.errorMessage`, `Project.repoCloneError`, `graphIndexError`, `promptGenerationError`, the `markdownRaw` placeholder of a failed domain, `StaticAnalyzerRun.errorMessage`. Most writers store `err.message` as it is: server paths, tracebacks, git and Python stderr, and sometimes a secret. The project owner reads these columns in the UI, through the API and in the run-failed emails. With `ALLOW_SIGNUP=true` the owner is not the operator. A few writers already store a public message (`FsWorkingCopyError.publicMessage`, `singleDomainFailureMessage`).

## Decision

- One helper writes every failure text that goes to the database. No writer stores `err.message` directly.
- A known error class gives its public message, on the `publicMessage` pattern.
- An unknown error gives a generic text: the phase, "details are in the server log" and the run id.
- The result goes through `redactThenCap(…, 1000)`: masked first, cut after (ADR-13).
- The raw error goes to `log.error`, with `runId` and `projectId`.
- No new column holds the raw detail.
- A guard test refuses a write of a failure column that does not use the helper.

Rejected: a raw-detail column for super-admins. It needs a migration, and it is one more place where a secret can be stored.

## Consequences

- The owner never sees a server path, a traceback or a secret in the UI, the API or an email.
- The operator reads the detail in the server log only. The run id in the message links the two. The log rotates daily, so old detail disappears.
- A new error class shows a specific message only when it defines a public message. Otherwise the owner sees the generic text.
- Rows written before the release keep their text.

## Detail

The failure path of each phase: `docs/00_reference/RUN-LIFECYCLE.md`. The pattern this generalizes: `FsWorkingCopyError` in `src/lib/repo/fs-working-copy.ts`.
