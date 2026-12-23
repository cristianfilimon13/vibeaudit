# ADR-09 — The graph store lives outside the working copy, keyed by project id

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

The code graph (`graph.db` and the `code-review-graph` data dir) lived in `<working copy>/.audit-graph/`. The working copy is the audited repository. A repository could commit `.audit-graph` as a symlink to another project's store, and the indexer then wrote over the other project's graph. The filesystem working copy also had to exclude, skip and carry `.audit-graph` through every refresh.

## Decision

- The store lives at `<CLONE_BASE_DIR>/graphs/<projectId>/`, next to `fs/` and `checklist-trials/`. `graphs` is a reserved name.
- The store path is built from the project id only, validated with the project-id pattern. No store path goes through the repository path.
- Every graph consumer takes the project id or the store location. The `.audit-graph` coupling in the filesystem working copy is removed.
- A missing store forces a full index, whatever `Project.lastIndexedSha` says.
- The retention sweep removes the store together with the clone or the working copy.
- Existing in-copy stores are rebuilt, not moved.

## Consequences

- No file in the audited repository can redirect a graph write.
- `git clean` and the filesystem refresh no longer need a graph exception.
- Every project with a graph indexes in full once after the deploy.
- A rollback to code that reads the old location needs `lastIndexedSha = null` on the affected projects, or the old incremental path builds an empty or partial graph.
- A new graph consumer must take the project id. Deriving a path from `repoPath` again reopens the hole.

## Detail

The graph layer: `ARCHITECTURE.md` (graph section). The existing path helpers: `src/lib/audit/graph/paths.ts`.
