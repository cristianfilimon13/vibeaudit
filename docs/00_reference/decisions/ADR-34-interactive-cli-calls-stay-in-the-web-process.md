# ADR-34 — Interactive CLI calls stay in the web process

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

Five web actions call a model and wait for the answer: the re-check, the compare match, phase detection, the one-domain prompt generation and the admin refinement rerun. On the CLI engines each of them starts the CLI inside the Next server process, over the audited repository. The security audit proposed to move them to the worker, so the web process never runs a CLI over untrusted code. That turns five synchronous actions into jobs with a status and a polling UI.

## Decision

- The five calls stay in the web process.
- They have the same protections as the worker: the shared spawn helper with the env allowlist and the group kill (ADR-08), the output cap (ADR-30), the signal cleanup of the Next server, operator settings only (ADR-08), working copies without symlinks (ADR-29).
- `SELF-HOSTING.md` says that the web process runs CLIs and needs the CLI login, like the worker.

## Consequences

- The web process carries the same CLI risk as the worker. The output cap bounds the memory of one call.
- The web image keeps the CLI binaries.
- A sixth interactive call, or a smaller web image, reopens this decision.

## Detail

Operator notes: `SELF-HOSTING.md`. Engine configuration: `docs/00_reference/ENGINES.md`.
