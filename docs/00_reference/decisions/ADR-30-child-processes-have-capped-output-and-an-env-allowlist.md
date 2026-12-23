# ADR-30 — Every child process has capped output, its own process group and an env allowlist

- **Status:** Accepted
- **Date:** 2026-12-09
- **Amends:** ADR-08

## Context

ADR-08 starts the audit CLIs through one spawn helper, with an env allowlist and a kill of the whole process group. Two gaps stayed:

- The helper buffered stdout and stderr with no cap. A loop in the model or in a tool can fill the memory of the worker. stdin had no error handler, so an early exit of the child (EPIPE) became an uncaught exception.
- The graph indexer (`code-review-graph`) ran over the audited repository outside the helper. It got the full parent environment (the database URL, the auth secret, the encryption keys), a SIGKILL to the direct child only, no abort signal and no output cap.

## Decision

Every child process that runs a model or an analyzer over the audited repository starts through the shared spawn helper: the CLI engines and the graph indexer.

- The child leads its own process group. Timeout and abort send SIGTERM to the group, then SIGKILL (ADR-08).
- The environment is an allowlist: the base names of ADR-08, the names each binary needs, and `AUDIT_CLI_ENV_PASSTHROUGH`. The indexer gets `PATH` with `~/.local/bin`, `CRG_DATA_DIR` and `CRG_REPO_ROOT`.
- stdout has a cap of 32 MiB. From stderr, the last 64 KiB stay. Past the cap, the group is killed and the call fails with `output_too_large`.
- An error on stdin rejects the call.

Opengrep keeps its own runner. It already follows the same rules, with a 20 MiB cap.

## Consequences

- A child process cannot fill the worker's memory and cannot read the app's secrets from its environment.
- A legitimate call that writes more than 32 MiB fails as a failed domain or a failed index. 32 MiB is a margin, not a measurement.
- An indexer that needs another variable fails until the operator adds the name to `AUDIT_CLI_ENV_PASSTHROUGH`.
- The redaction order of ADR-13 stays: the stderr tail is masked first and cut after.

## Detail

Engine configuration: `docs/00_reference/ENGINES.md`. The code: `src/lib/audit/cli-process.ts`, `src/lib/audit/graph/python-wrapper.ts`. The pattern: `src/lib/checklist/opengrep/run.ts`.
