# ADR-43 — Project writes and working copies need separate locks

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

PostgreSQL releases an advisory lock when its session ends. Git can still be writing to the shared working copy at that point. Another worker could start using those files while the previous worker shuts down. Reconnecting to record a failure could also overwrite the new worker's state.

## Decision

Acquire the PostgreSQL project lock first, then take a file lock on the clone volume. Use the database session that acquired the lock for project preparation writes, including failure handling. Losing the session stops the work. Only a new holder of both locks can recover abandoned preparation state.

Hold the file lock until the processes using the copy have stopped. Every participant, including retention, uses the same lock file under `.locks/`. Leave that file in place so all contenders lock the same inode.

## Consequences

An operation can still find a busy checkout after the old database session has ended. An interactive request can return HTTP 409. A worker can defer the job while the old process group exits. The shared volume must support file locking.

## Detail

See [Project ownership](../../../ARCHITECTURE.md#project-ownership), [ADR-38](ADR-38-clone-and-index-stop-on-cancel.md) and `src/lib/queue/project-lock.ts`.
