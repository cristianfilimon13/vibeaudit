/**
 * Cancellation primitives shared by the audit engines and the runner.
 *
 * Kept dependency-free on purpose: the CLI clients import it, and pulling Prisma
 * in through this path would make every engine unit test boot the database
 * layer. The DB-backed watcher that produces the signal lives in
 * `run-cancellation.ts`.
 */

/**
 * Thrown when an in-flight engine call is stopped because the run that owns it
 * was canceled. Distinct from an engine failure: the runner must NOT write a
 * failure placeholder or burn a retry attempt for one of these — there is
 * nothing to retry, the run is gone.
 */
export class AuditCanceledError extends Error {
  constructor(message = "Audit run canceled") {
    super(message);
    this.name = "AuditCanceledError";
  }
}

export function isAuditCanceledError(error: unknown): error is AuditCanceledError {
  return error instanceof AuditCanceledError;
}

/**
 * For a catch that swallows per-unit errors: let a cancel through, return on
 * anything else. The CLI engines reject with an AuditCanceledError, which goes
 * on as is. The API engines reject with their SDK's own abort error, so once
 * the signal is aborted any caught error is the cancel and becomes an
 * AuditCanceledError.
 */
export function rethrowIfCanceled(error: unknown, signal?: AbortSignal | null): void {
  if (isAuditCanceledError(error)) throw error;
  if (signal?.aborted) throw new AuditCanceledError();
}

/**
 * How long a CLI child gets to exit on SIGTERM before we escalate to SIGKILL.
 *
 * The claude/codex CLIs flush output and tear down their session on SIGTERM, so
 * the polite signal is worth waiting for — but not forever. A production run
 * (2026-08-20) showed the failure mode when nothing escalates: an audit that
 * outlives its own run.
 */
export const CLI_KILL_GRACE_MS = 5_000;
