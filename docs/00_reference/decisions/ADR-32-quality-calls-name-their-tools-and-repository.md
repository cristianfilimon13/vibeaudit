# ADR-32 — Quality calls name their tools and their repository

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

`sendQualityPrompt` runs the refinement reviewer, the re-check, the semantic match and the checklist judge on the run's engine. Two of its options were optional. Without `repoPath`, the CLI ran in `process.cwd()`: the app's own source tree. Without `cliTools`, the CLI kept its default tools. The Codex path ignored `cliTools` and always ran in the repository with its shell. A new caller could, by omission, give a model the app's source or every default tool.

## Decision

- `repoPath` and `cliTools` are required. There is no fallback.
- Each caller names its tools: the re-check `Read`, `Grep` and `Glob`; the semantic match and the checklist judge `[]`; the batch reviewer as today.
- On Codex, `cliTools` does not limit the call: Codex runs in the repository with its shell, as today. An empty working directory (`--cd`) would change only the cwd: the read-only sandbox still allows reads by absolute path on a host without seccomp, and no Codex config key turns off the shell.
- The unused single-finding reviewer call (`reviewFinding`) is deleted.

## Consequences

- A missing option is a type error. The type check is the regression guard.
- Every new quality call must decide which tools its model needs.
- On Codex, `[]` is a declaration, not a limit: the model keeps its shell and can read the repository. Under Docker's default seccomp profile the Codex shell does not start.

## Detail

Engine routing: the "Audit refinement pipeline" section of `CLAUDE.md`, and `docs/00_reference/ENGINES.md`. The code: `src/lib/audit/quality-llm.ts`.
