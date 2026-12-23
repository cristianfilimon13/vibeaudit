# ADR-24 — Graph indexing is not part of the Docker image in v1

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

Graph indexing needs two things that the image does not have. The first is the `code-review-graph` CLI, a Python tool that the worker starts as a child process. The second is the native binding of `better-sqlite3`: the image installs with `--ignore-scripts`, so the binding is not built. `AUDIT_GRAPH_INDEXING_ENABLED` is off by default. To ship the graph in the image would add Python and a second dependency chain that no lockfile of the project covers.

## Decision

- The v1 image has no `code-review-graph` and no `better-sqlite3` binding.
- Graph indexing is supported only on a dev checkout, where the operator installs `code-review-graph`. The docs name the tested version: 2.3.9.
- In the Docker stack, `AUDIT_GRAPH_INDEXING_ENABLED` stays off. The docs say so.
- The code has no version pin and no hash pin for the tool. The operator supplies it.

## Consequences

- The image stays without Python.
- With the flag on in the Docker stack, a run fails at the index phase with the error of the missing native binding of `better-sqlite3`: the graph store opens before the CLI runs. The docs name that error.
- Audits in the image run without graph context. The checklist readers first check that the graph file exists. The independent checkout lock in [ADR-43](ADR-43-project-and-checkout-locks.md) uses Node's built-in SQLite in both images.
- On a dev checkout, the operator supplies the indexer and verifies its provenance. The wrapper builds the child environment with `buildCliEnv("graph")`, merges any explicit overrides and sets the two graph paths. See [the child process policy](ADR-30-child-processes-have-capped-output-and-an-env-allowlist.md).
- To put the graph into the image later needs a new decision, with a pinned install of the tool and a built binding.

## Detail

The code: `src/lib/audit/graph/python-wrapper.ts` (the wrapper), `src/lib/queue/graph-index-worker.ts` (the failure path), and `SELF-HOSTING.md` for the operator text.
