import { Worker, Job } from "bullmq";
import { getRedisConnection } from "./client";
import { handleDeadLetteredJob } from "./dead-letter";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { runAudit, runSingleDomain } from "@/lib/audit/runner";
import {
  renewAuditOneLock,
  releaseAuditOneLock,
  markAuditOneLockFailed,
  setAuditOneLockPhase,
} from "@/lib/audit/audit-one-lock";
import { validateEnv } from "@/lib/env";
import { refineAuditRun } from "@/lib/audit/refinement";
import { reconcileCrossRun } from "@/lib/audit/lineage/reconcile";
import { isAuditCanceledError, rethrowIfCanceled } from "@/lib/audit/cancellation";
import { publicFailureText } from "@/lib/audit/failure-text";
import {
  watchRunCancellation,
  type RunCancellationWatcher,
} from "@/lib/audit/run-cancellation";
import { RULES_VERSION } from "@/lib/audit/refinement/rules/registry";
import type { AuditJobData } from "./audit-queue";
import {
  sendRunCompleteEmail,
  sendRunFailedEmail,
} from "@/lib/notifications/send-run-email";
import { transitionRun } from "@/lib/audit/run-transitions";
import { isTerminalStatus } from "@/lib/audit/run-statuses";
import { processProjectJob } from "./project-work";
import { acquireRunLock } from "./run-lock";
import { branchOfRun, missingBranchMessage } from "@/lib/audit/run-branch";
import { RemoteBranchNotFoundError } from "@/lib/github/errors";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";
import { readSignedJobData } from "./signing";
import { runWithRequestContext } from "@/lib/request-context";

const AUDIT_LOCK_MS = 8 * 60 * 60 * 1000;
const WORKER = { worker: "AuditWorker" } as const;
const FAILURE_PHASE = { AUDIT: "audit", REFINE: "refinement", RECONCILE: "match" } as const;

class AuditRunTerminalFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditRunTerminalFailureError";
  }
}

async function processAuditJob(job: Job<AuditJobData>, token?: string): Promise<void> {
  const data = readSignedJobData(job, "AuditWorker");
  // Re-establish the correlation context from the payload so every downstream
  // log line (runner, refinement, reconcile) carries requestId + auditRunId —
  // the web→queue→worker journey shares one requestId.
  return runWithRequestContext(
    { requestId: data.requestId, auditRunId: data.auditRunId },
    () => runAuditJob(job, data, token)
  );
}

async function runAuditJob(job: Job<AuditJobData>, data: AuditJobData, token?: string): Promise<void> {
  log.info("[AuditWorker] Job received", {
    auditRunId: data.auditRunId,
    requestId: data.requestId,
  });

  // Durable single-domain re-audit (audit-one). Handled on its own path —
  // it re-scores an existing run in place and must bypass the terminal-skip guard
  // below (the re-scored run is typically already COMPLETED).
  if (data.singleDomain) {
    await processSingleDomainJob(job, data, token);
    return;
  }

  const { auditRunId, continueRun } = data;

  // Idempotency guard: BullMQ may redeliver a job whose lock expired even
  // though the worker actually finished (lockDuration too short, host paused,
  // etc). If the run is already in a terminal state, do not re-process —
  // re-running would overwrite COMPLETED state via runner.ts:337 and then
  // fail at unique constraints on auditResult inserts.
  const existing = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    select: { status: true, projectId: true },
  });
  if (existing && isTerminalStatus(existing.status)) {
    // A canceled redelivery can still own abandoned inline-index markers.
    // Acquiring a fresh owner recovers those before skipping terminal work.
    return processProjectJob(job, token, existing.projectId, null, async () => {
      log.info("[AuditWorker] Skip — run already in terminal state", {
        auditRunId,
        status: existing.status,
      });
    });
  }

  if (!existing) return;
  return processProjectJob(job, token, existing.projectId, null, async (owner) => {
    const lockSignal = owner.signal;
    const runLock = await acquireRunLock(auditRunId);
    if (!runLock.held) {
      log.warn("[AuditWorker] Skip — run lock already held", {
        auditRunId,
      });
      return;
    }

    log.info("[AuditWorker] Starting audit run", { auditRunId });

    // One cancel watcher for the whole job: the audit, the refinement and the
    // reconcile all stop on the same signal. Created inside the try so the
    // finally releases the run lock even when the watcher cannot start.
    let watcher: RunCancellationWatcher | null = null;
    try {
      // The phase can advance while this delivery waits for either lock. Resume
      // from the row protected by both owners, never the pre-lock snapshot.
      const current = await prisma.auditRun.findUnique({
        where: { id: auditRunId },
        select: { status: true },
      });
      if (!current || isTerminalStatus(current.status)) return;
      watcher = await watchRunCancellation(auditRunId);
      const signal = AbortSignal.any([watcher.signal, lockSignal]);
      signal.throwIfAborted();

      // Resume branch: a job redelivered while in RECONCILING re-enters reconcile
      // only. reconcileCrossRun is idempotent (guards on AuditRun.reconciledAt),
      // mirroring the REFINING resume branch below.
      if (current.status === "RECONCILING") {
        await reconcileCrossRun(auditRunId, { signal });
      } else {
        let refinementStatus: "COMPLETED" | "PARTIAL_FAILED" | "FAILED";
        if (current.status === "REFINING") {
          // The progress-aware heartbeat lives inside refineAuditRun (co-located
          // with the reviewer-batch progress counter), so the worker does not wrap
          // refinement here.
          refinementStatus = await runRefinementWithFallback(auditRunId, signal, existing.projectId);
        } else {
          await runAudit(auditRunId, {
            // Project lock loss redelivers the original payload, which need not
            // have the watchdog's continue flag. Keep already-paid domain rows.
            continueRun: continueRun === true || current.status === "RUNNING" || current.status === "PARSING",
            signal,
          });
          // The watcher also stops on FAILED. Read that terminal outcome
          // before deciding whether to skip the failure notification.
          lockSignal.throwIfAborted();

          const completedRun = await prisma.auditRun.findUnique({
            where: { id: auditRunId },
            select: { status: true, errorMessage: true },
          });

          if (completedRun?.status === "FAILED") {
            throw new AuditRunTerminalFailureError(
              completedRun.errorMessage ?? "Audit run failed"
            );
          }

          // runAudit returns early when the run was canceled mid-flight.
          // Stop here instead of attempting REFINING — the transition would be
          // refused anyway, and the rejection warn reads like a bug when it is
          // just a user pressing stop. Narrowly CANCELED on purpose: FAILED is
          // handled above, and COMPLETED still owes the run its refinement pass.
          if (completedRun?.status === "CANCELED") {
            log.info("[AuditWorker] Stopping — run was canceled", { auditRunId });
            return;
          }

          signal.throwIfAborted();
          const movedToRefining = await transitionRun(auditRunId, "REFINING", WORKER);
          if (!movedToRefining) return;

          refinementStatus = await runRefinementWithFallback(auditRunId, signal, existing?.projectId);
        }
        signal.throwIfAborted();
        if (refinementStatus === "FAILED") {
          log.error("[AuditWorker] Refinement failed", { auditRunId });
        }

        // Comparative runs reconcile against the previous run after refinement.
        // Reconcile failure surfaces (run → FAILED with failedPhase RECONCILE);
        // the watchdog recovers a *stale* RECONCILING run via the idempotent guard.
        const run = await prisma.auditRun.findUnique({
          where: { id: auditRunId },
          select: { previousRunId: true },
        });
        signal.throwIfAborted();
        if (run?.previousRunId) {
          const movedToReconciling = await transitionRun(auditRunId, "RECONCILING", WORKER);
          if (!movedToReconciling) return;
          await reconcileCrossRun(auditRunId, { signal });
        }
      }

      signal.throwIfAborted();
      const completed = await transitionRun(auditRunId, "COMPLETED", WORKER, {
        completedAt: new Date(),
      });
      if (!completed) return;

      log.info("[AuditWorker] Audit run completed", { auditRunId });
      notifyRunComplete(auditRunId);
    } catch (error) {
      lockSignal.throwIfAborted();
      const detail = error instanceof Error ? error.message : String(error);

      // The failure effects (error log, failed email, rethrow to BullMQ) fire only
      // when the run is really FAILED. A run that is already CANCELED or otherwise
      // terminal refuses the transition, and the job ends quietly. A cancel does
      // not try the FAILED edge at all: the run is already closed to writes.
      let failed = error instanceof AuditRunTerminalFailureError;
      const canceled = isAuditCanceledError(error) || watcher?.signal.aborted === true;
      if (!failed && !canceled) {
        const current = await prisma.auditRun.findUnique({
          where: { id: auditRunId },
          select: { status: true },
        });
        const failedPhase =
          current?.status === "RECONCILING"
            ? "RECONCILE"
            : current?.status === "REFINING"
              ? "REFINE"
              : "AUDIT";
        failed = await transitionRun(auditRunId, "FAILED", WORKER, {
          failedPhase,
          errorMessage: publicFailureText(error, {
            phase: FAILURE_PHASE[failedPhase],
            runId: auditRunId,
            projectId: existing?.projectId,
          }),
          completedAt: new Date(),
        });
      }

      if (!failed) {
        log.info("[AuditWorker] Run no longer active; skipping failure effects", {
          auditRunId,
          error: detail,
        });
        return;
      }

      log.error("[AuditWorker] Audit run failed", {
        auditRunId,
        error: detail,
      });

      notifyRunFailed(auditRunId);
      throw error;
    } finally {
      watcher?.stop();
      await runLock.release();
    }
  });
}

// Durable single-domain re-audit. Runs runSingleDomain on the queue/worker
// (not fire-and-forget in the web process, which was orphaned on a web restart) and
// owns the audit-one Redis lock the job was launched under: renew while the LLM call
// runs, write each phase for the domain page, release on success, mark failed on error.
// The user sees this text on the domain page.
function singleDomainFailureMessage(
  error: unknown,
  run: { branch: string | null; project: { branch: string } }
): string {
  if (
    error instanceof RemoteBranchNotFoundError ||
    (error instanceof FsWorkingCopyError && error.code === "branch_not_found")
  ) {
    return missingBranchMessage(branchOfRun(run, run.project), run.project.branch);
  }
  // A working-copy failure carries the server's paths in its message, so the
  // user gets the fixed text.
  if (error instanceof FsWorkingCopyError) return error.publicMessage;
  return error instanceof Error ? error.message : String(error);
}

async function processSingleDomainJob(job: Job<AuditJobData>, data: AuditJobData, token?: string): Promise<void> {
  const {
    auditRunId,
    singleDomain,
    engine,
    engineModel,
    keySource,
    auditOneLockToken,
    auditOneUserId,
  } =
    data;
  if (!singleDomain) return;

  const run = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    select: { projectId: true, branch: true, project: { select: { branch: true } } },
  });
  if (!run) {
    log.warn("[AuditWorker] Single-domain job — run not found", { auditRunId });
    return;
  }
  const projectId = run.projectId;

  return processProjectJob(job, token, projectId, { ownAuditRunId: auditRunId }, async (owner) => {
    const lockTtlMs = validateEnv().AUDIT_ONE_LOCK_TTL_MS;
    const renewIntervalMs = Math.max(1_000, Math.floor(lockTtlMs / 3));
    const renewTimer = auditOneLockToken
      ? setInterval(() => {
          void renewAuditOneLock(projectId, auditOneLockToken);
        }, renewIntervalMs)
      : null;
    renewTimer?.unref?.();

    log.info("[AuditWorker] Starting single-domain audit", {
      auditRunId,
      projectId,
      domain: singleDomain,
    });

    try {
      await runSingleDomain(projectId, singleDomain, {
        lockSignal: owner.signal,
        engine,
        engineModel,
        keySource,
        auditRunId,
        // Not awaited, like the renew: the phase only feeds the progress display,
        // and ioredis holds commands while Redis is down. One connection keeps
        // its command order, so the phases still land in order.
        onPhase: auditOneLockToken
          ? (phase) => {
              void setAuditOneLockPhase(projectId, auditOneLockToken, phase);
            }
          : undefined,
      });
      // A lost session defers this same job. It still owns the reservation
      // on redelivery, so neither release it nor publish a terminal error.
      owner.signal.throwIfAborted();
      if (auditOneLockToken) {
        await releaseAuditOneLock(projectId, auditOneLockToken);
      }
      log.info("[AuditWorker] Single-domain audit completed", {
        auditRunId,
        projectId,
        domain: singleDomain,
      });
    } catch (error) {
      owner.signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      if (auditOneLockToken && auditOneUserId) {
        await markAuditOneLockFailed(projectId, auditOneLockToken, {
          domain: singleDomain,
          userId: auditOneUserId,
          // The domain page shows the failure only on the run it re-scored.
          runId: auditRunId,
          error: singleDomainFailureMessage(error, run),
        });
      }
      log.error("[AuditWorker] Single-domain audit failed", {
        auditRunId,
        projectId,
        domain: singleDomain,
        error: message,
      });
      throw error;
    } finally {
      if (renewTimer) clearInterval(renewTimer);
    }
  });
}

function notifyRunComplete(auditRunId: string) {
  void sendRunCompleteEmail(auditRunId).catch((error) => {
    log.error("[AuditWorker] Run complete email failed", {
      auditRunId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

async function runRefinementWithFallback(
  auditRunId: string,
  signal: AbortSignal,
  projectId: string | undefined
): Promise<"COMPLETED" | "PARTIAL_FAILED" | "FAILED"> {
  try {
    return (await refineAuditRun(auditRunId, { signal })).status;
  } catch (error) {
    // A canceled run is terminal: it gets no FAILED refinement row. The cancel
    // goes on to the job's catch, which skips the failure effects.
    rethrowIfCanceled(error, signal);
    const errorMessage = publicFailureText(error, {
      phase: "refinement",
      runId: auditRunId,
      projectId,
    });
    // The stack for a pre-pipeline failure stays in the operator's log.
    log.error("[Refinement] engine failed (pre-pipeline)", {
      auditRunId,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    await prisma.auditRefinementRun.upsert({
      where: { auditRunId },
      create: {
        auditRunId,
        status: "FAILED",
        startedAt: new Date(),
        completedAt: new Date(),
        rulesVersion: RULES_VERSION,
        reviewerModelVersion: "claude-sonnet-4-6",
        reviewerPromptVersion: "v1",
        reviewerCallsCount: 0,
        reviewerCallsFailed: 0,
        reviewerCostUsd: 0,
        findingsInput: 0,
        findingsVisible: 0,
        findingsHidden: 0,
        findingsRedacted: 0,
        findingsContradicted: 0,
        findingsWeakEvidence: 0,
        findingsAbsenceClaim: 0,
        findingsDuplicateCrossDomain: 0,
        hallucinationRate: null,
        errorMessage,
      },
      update: {
        status: "FAILED",
        completedAt: new Date(),
        errorMessage,
      },
    });
    return "FAILED";
  }
}

function notifyRunFailed(auditRunId: string) {
  void sendRunFailedEmail(auditRunId).catch((error) => {
    log.error("[AuditWorker] Run failed email failed", {
      auditRunId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

let worker: Worker<AuditJobData> | null = null;

export function startAuditWorker(): Worker<AuditJobData> {
  if (worker) return worker;

  worker = new Worker<AuditJobData>("audit-runs", processAuditJob, {
    connection: getRedisConnection(),
    concurrency: 1,
    // Audits routinely run for hours via CLI subprocesses. The default
    // 30s lock is far too aggressive — Redis ping jitter under load was
    // causing stalled-flag flips and job redelivery, which corrupted the
    // run state. maxStalledCount: 0 disables redelivery entirely; the
    // idempotency guard above is the safety net if it ever happens.
    lockDuration: AUDIT_LOCK_MS,
    stalledInterval: 60_000,
    maxStalledCount: 0,
  });

  worker.on("completed", (job) => {
    log.info("[AuditWorker] Job completed", { jobId: job.id });
  });

  worker.on("failed", (job, error) => {
    log.error("[AuditWorker] Job failed", {
      jobId: job?.id,
      error: error.message,
    });
    void handleDeadLetteredJob({ job, queue: "audit-runs", failedPhase: "AUDIT", error }).catch(
      (e) =>
        log.error("[AuditWorker] dead-letter handling failed", {
          error: e instanceof Error ? e.message : String(e),
        })
    );
  });

  return worker;
}

export async function stopAuditWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
