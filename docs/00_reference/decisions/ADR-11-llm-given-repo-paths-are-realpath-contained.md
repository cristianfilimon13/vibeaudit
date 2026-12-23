# ADR-11 — Every repo read of an LLM-given path is realpath-contained

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

Finding paths and checklist paths come from model output. The evidence rules joined them to the repository path with `path.join` and read the result. The checklist readers used a lexical check or none. A `../` path or a committed symlink let a read leave the repository.

## Decision

- One resolver checks every repo read of a path that a model gave: `resolveContainedPath(repoPath, candidate)` in `src/lib/audit/tools/contained-path.ts`. It builds on `assertPathInRepo`: realpath of the root and of the target, and the target must stay inside the root. Only a `..` segment leaves the root, so a folder named `..config` inside the repository stays inside.
- Callers pass the raw model path as `candidate`. The resolver joins it to the resolved repository path itself, so a model path with a leading `/` stays relative to the repository, as before. A caller that joins first double-joins the repository path.
- A path outside the repository counts as a missing file (`missing_file` in the path-exists rule) or as a skip. It never fails the run.
- The evidence file cache keys on the real path.

## Consequences

- No evidence rule or checklist step reads outside the repository, through `../` or through a symlink.
- A finding that cites a file outside the repository reads as contradicted, which is correct.
- A new reader of a model-given path must use the resolver. A bare `path.join` read reopens the hole.

## Detail

The resolver: `src/lib/audit/tools/contained-path.ts`. The guard under it: `src/lib/audit/tools/path-guard.ts`.
