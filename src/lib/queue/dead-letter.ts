import type { Job } from "bullmq";

import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { publicFailureText } from "@/lib/audit/failure-text";
import { ACTIVE_AUDIT_STATUSES } from "@/lib/audit/run-statuses";
import type { AuditRunFailedPhase } from "@/generated/prisma";

import { isTrustedJob, verifyJob } from "./signing";

// The session owner exhausted its transactional failure write. A listener
// cannot replay it after the project has been released.
export class FailureWriteError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * Whether a BullMQ job has exhausted all its configured attempts — i.e. this
 * `failed` event is the job's final, dead-lettered failure rather than an
 * intermediate retry.
 */
export function isDeadLettered(job: Job | undefined): boolean {
  if (!job) return false;
  const maxAttempts = job.opts?.attempts ?? 1;
  return job.attemptsMade >= maxAttempts;
}

function extractAuditRunId(job: Job): string | null {
  // Call only after isTrustedJob: the id marks a real run FAILED, and anyone who
  // can write to Redis can also read a real run id from the queued jobs. Signed
  // job data carries its fields at top level alongside `__sig`.
  const data = job.data as { auditRunId?: string | null } | undefined;
  return data?.auditRunId ?? null;
}

/**
 * Dead-letter handling for the audit/clone/graph/prompt-gen
 * queues. When a job exhausts its BullMQ attempts, mark the linked AuditRun FAILED
 * so the watchdog's active-status scan excludes it — the watchdog re-queues *stale*
 * (live) runs; a dead-lettered job is *poison* and must NOT be auto-retried (it would
 * re-burn LLM spend). The two paths must never double-count a run, hence the FAILED
 * flip. DLQ landings are logged (`dlq_job_landed`) so DLQ depth can be surfaced.
 *
 * The status flip is conditional (only ACTIVE runs) so it never clobbers a run that
 * already reached COMPLETED / CANCELED / FAILED — idempotent and safe to call from
 * every worker's `failed` listener.
 *
 * Job data counts only after the signature verifies, or with enforcement off. A
 * job that is not trusted (a bad signature with enforcement on) is logged with
 * `signatureValid: false`; its data is not read and no run is touched.
 */
export async function handleDeadLetteredJob(input: {
  job: Job | undefined;
  queue: string;
  failedPhase: AuditRunFailedPhase;
  error: Error;
}): Promise<void> {
  const { job, queue, failedPhase, error } = input;
  if (!job || !isDeadLettered(job)) return; // no job, or retries remain — not dead-lettered yet

  const trusted = isTrustedJob(job);
  const auditRunId = trusted ? extractAuditRunId(job) : null;
  log.warn("dlq_job_landed", {
    queue,
    jobId: job.id ?? null,
    auditRunId,
    signatureValid: verifyJob(job),
    attemptsMade: job.attemptsMade,
    error: error.message,
  });

  if (!trusted) return;
  // Writing only the run after a rolled-back failure would strand the other
  // rows mid-step and exclude the run from watchdog recovery.
  if (error instanceof FailureWriteError) throw error;
  if (!auditRunId) return;

  await prisma.auditRun.updateMany({
    where: { id: auditRunId, status: { in: [...ACTIVE_AUDIT_STATUSES] } },
    data: {
      status: "FAILED",
      failedPhase,
      errorMessage: publicFailureText(error, { phase: "dead_letter", runId: auditRunId }),
    },
  });
}
