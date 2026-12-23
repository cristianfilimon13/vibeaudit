import { Worker, Job } from "bullmq";
import { getRedisConnection } from "./client";
import { handleDeadLetteredJob } from "./dead-letter";
import { PRIOR_RUN, recordPreparationFailure } from "./preparation-failure";
import { processProjectJob, projectOwner } from "./project-work";
import { log } from "@/lib/logger";
import type { KeySource } from "@/lib/audit/backend";
import { publicFailureNote, publicFailureText } from "@/lib/audit/failure-text";
import { generateProjectPrompts, projectNeedsPromptGeneration } from "@/lib/audit/prompt-generator";
import { branchOfRun } from "@/lib/audit/run-branch";
import { ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { ensureCloneOnBranch } from "@/lib/github/fetch-project";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import type { PromptGenerationJobData } from "./prompt-generation-queue";
import { getAuditQueue } from "./audit-queue";
import { enqueueProjectJob, readSignedJobData } from "./signing";
import { transitionRun } from "@/lib/audit/run-transitions";
import { withAuditRunHeartbeat } from "@/lib/audit/run-heartbeat";
import { isRunCanceled } from "@/lib/audit/run-checks";
import { watchRunCancellation } from "@/lib/audit/run-cancellation";
import { isAuditCanceledError } from "@/lib/audit/cancellation";

const PROMPT_GENERATION_LOCK_MS = 8 * 60 * 60 * 1000;
// Tighter than the 5-min watchdog scan so a healthy long generation keeps
// audit_runs.updatedAt fresh and never trips the 10-min PREPARING window.
const PROMPT_GEN_HEARTBEAT_INTERVAL_MS = 60_000;
const WORKER = { worker: "PromptGenerationWorker" } as const;

/**
 * The key source stored on the run. A legacy run has none (null), and the
 * generator then derives it from the project, as it did before runs stored it.
 */
function runKeySource(stored: string | null): KeySource | undefined {
  switch (stored) {
    case "managed":
    case "byok":
      return stored;
    default:
      return undefined;
  }
}

/**
 * A generation stopped by a cancel leaves the project at rest, without an
 * error. The prompts already generated stay. The next run goes back to prompt
 * generation only when an active domain has no prompt (the coverage check in
 * `projectNeedsPromptGeneration`); that generation then runs every active domain.
 */
async function resetPromptGenerationStatus(projectId: string): Promise<void> {
  await projectOwner(projectId).db.project.updateMany({
    where: { id: projectId, deletedAt: null, promptGenerationStatus: "GENERATING" },
    data: { promptGenerationStatus: "PENDING", promptGenerationError: null },
  });
}

export async function processPromptGenerationJob(
  job: Job<PromptGenerationJobData>, token?: string
): Promise<void> {
  const data = readSignedJobData(
    job,
    "PromptGenerationWorker"
  );

  return processProjectJob(job, token, data.projectId, data.auditRunId ? null : {},
    () => generate(job, data));
}

async function generate(job: Job<PromptGenerationJobData>, { projectId, engine, auditRunId }: PromptGenerationJobData) {
  const { db: prisma, signal: lockSignal } = projectOwner(projectId);
  log.info("[PromptGenerationWorker] Starting generation", {
    projectId,
    engine,
    auditRunId,
  });

  // Idempotency guard: a redelivered or watchdog-requeued job must not re-run
  // generation for a run that already advanced past the prep phase — doing so
  // would revert e.g. a RUNNING run back to PREPARING_PROMPTS via the write
  // below. Mirrors the audit worker's terminal-state guard.
  const run = auditRunId
    ? await prisma.auditRun.findUnique({
        where: { id: auditRunId },
        select: { status: true, branch: true, engine: true, engineModel: true, keySource: true },
      })
    : null;
  if (auditRunId && run?.status !== "PREPARING_PROMPTS") {
    log.info("[PromptGenerationWorker] Skip — run is not preparing prompts", {
      auditRunId,
      status: run?.status,
    });
    return;
  }

  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      id: true,
      repoType: true,
      repoPath: true,
      branch: true,
      autoStartFirstAudit: true,
      ...(!auditRunId && {
        auditRuns: PRIOR_RUN,
        promptGenerationStatus: true,
        promptsGeneratedAt: true,
      }),
      userId: true,
      name: true,
    },
  });

  if (!project) {
    throw new Error(`Project ${projectId} not found or deleted`);
  }

  // Legacy handoffs have no run phase to fence a redelivery. Check under the
  // project lock, before changing the badge or making another paid call. A
  // later handoff may still be needed for a newly activated domain.
  if (!auditRunId && project.promptGenerationStatus === "COMPLETED") {
    if ((project.promptsGeneratedAt && project.promptsGeneratedAt.getTime() >= job.timestamp) ||
        !(await projectNeedsPromptGeneration(projectId))) {
      return;
    }
  }

  // A rejected delivery never owned the project badge. In particular,
  // leave a newer generation's completed result untouched.
  if (auditRunId) {
    const ok = await transitionRun(auditRunId, "PREPARING_PROMPTS", WORKER, {
      failedPhase: null,
      errorMessage: null,
    }, prisma);
    if (!ok) return;
  }

  const startedUpdate = await prisma.project.updateMany({
    where: { id: projectId, deletedAt: null },
    data: { promptGenerationStatus: "GENERATING" },
  });
  if (startedUpdate.count === 0) {
    log.warn("[PromptGenerationWorker] Project deleted before generation started", { projectId });
    return;
  }

  // A cancel reaches the generation through this watcher: the call in flight
  // stops within one poll, and the worker (concurrency 1) is free again.
  const watcher = auditRunId ? await watchRunCancellation(auditRunId) : null;

  const signal = watcher ? AbortSignal.any([lockSignal, watcher.signal]) : lockSignal;
  let generationCompleted = false;
  try {
    const localPath = resolveLocalPath(project);
    // Tap generateProjectPrompts' progress as the heartbeat's progress
    // marker. `completed` is monotonic (prompts generated so far), so a stalled
    // generation leaves it flat and the watchdog can detect the run as stale.
    let latestProgress = 0;
    // The prompts of a run describe the branch it audits. A READY GitHub project
    // skips the clone phase, so its clone can still be on the branch of an earlier
    // run. A filesystem working copy was just built on this branch (PREPARING_CLONE).
    const branch = run ? branchOfRun(run, project) : project.branch;
    // A run's prompts are generated and billed on the run's engine, model and
    // key source, fixed at launch. A job without a run uses the job's engine.
    const generationOptions = run
      ? {
          engine: run.engine ?? engine,
          engineModel: run.engineModel,
          keySource: runKeySource(run.keySource),
        }
      : { engine };
    const runGeneration = async () => {
      signal.throwIfAborted();
      if (run) await ensureCloneOnBranch(project, branch, { auditRunId }, signal);
      else await ensureSafeClone(project, signal);
      return generateProjectPrompts(
        project.id,
        localPath,
        branch,
        (progress) => {
          latestProgress = progress.completed;
          void job.updateProgress(progress);
        },
        { ...generationOptions, signal }
      );
    };
    const result = auditRunId
      ? await withAuditRunHeartbeat(auditRunId, runGeneration, {
          intervalMs: PROMPT_GEN_HEARTBEAT_INTERVAL_MS,
          getProgress: () => latestProgress,
        })
      : await runGeneration();
    signal.throwIfAborted();
    const errorSummary = Object.entries(result.errors)
      .map(([domain, message]) => `${domain}: ${message}`)
      .join("; ");

    if (result.succeeded === 0 && result.failed > 0) {
      throw new Error(
        errorSummary
          ? `Prompt generation failed for all ${result.failed} domains: ${errorSummary}`
          : `Prompt generation failed for all ${result.failed} domains`
      );
    }

    if (result.failed > 0) {
      log.error("[PromptGenerationWorker] Some domains failed", {
        projectId,
        auditRunId,
        error: errorSummary,
      });
    }
    const completedUpdate = await prisma.project.updateMany({
      where: { id: projectId, deletedAt: null },
      data: {
        promptGenerationStatus: "COMPLETED",
        promptsGeneratedAt: new Date(),
        promptGenerationError:
          result.failed > 0
            ? publicFailureNote(
                `Prompt generation completed with ${result.failed} failed ${result.failed === 1 ? "domain" : "domains"}.`
              )
            : null,
      },
    });
    if (completedUpdate.count === 0) {
      log.warn("[PromptGenerationWorker] Project deleted between start and completion", { projectId });
      return;
    }

    generationCompleted = true;
    log.info("[PromptGenerationWorker] Generation completed", {
      projectId,
      succeeded: result.succeeded,
      failed: result.failed,
    });

    if (await isRunCanceled(auditRunId, "PromptGenerationWorker")) return;

    if (auditRunId) {
      const ok = await transitionRun(auditRunId, "PENDING", WORKER);
      if (!ok) return;
      signal.throwIfAborted();
      await enqueueProjectJob(
        getAuditQueue(),
        `audit-${auditRunId}`,
        { auditRunId },
        { jobId: auditRunId }
      );
      log.info("[PromptGenerationWorker] handoff → audit", {
        projectId,
        auditRunId,
      });
    }
  } catch (error) {
    lockSignal.throwIfAborted();
    // The prompts and any partial result are already committed. Neither a
    // failed audit enqueue nor a concurrent cancel can undo that result.
    if (generationCompleted) {
      if (watcher?.signal.aborted) return;
      const failed = await recordPreparationFailure({
        ...WORKER,
        project,
        auditRunId,
        legacyAutoStart: false,
        failedPhase: "AUDIT",
        reason: "launch_failed",
        errorMessage: publicFailureText(error, { phase: "launch", runId: auditRunId, projectId }),
      });
      if (!failed) return;
      throw error;
    }
    // A canceled run is terminal: no FAILED, no failure email, no rethrow.
    // Once the signal is aborted, any error caught here is the cancel.
    if (auditRunId && (isAuditCanceledError(error) || watcher?.signal.aborted)) {
      await resetPromptGenerationStatus(projectId);
      log.info("[PromptGenerationWorker] Generation stopped — run canceled", {
        projectId,
        auditRunId,
      });
      return;
    }

    const detail = error instanceof Error ? error.message : String(error);
    const errorMessage = publicFailureText(error, {
      phase: "prompt_generation",
      runId: auditRunId,
      projectId,
    });
    const failed = await recordPreparationFailure({
      ...WORKER,
      project,
      auditRunId,
      legacyAutoStart: !auditRunId && project.autoStartFirstAudit && !project.auditRuns?.length,
      reason: "prompt_gen_failed",
      failedPhase: "PROMPTS",
      errorMessage,
      writeStep: async (tx) => {
        const updated = await tx.project.updateMany({
          where: { id: projectId, deletedAt: null },
          data: { promptGenerationStatus: "FAILED", promptGenerationError: errorMessage },
        });
        return updated.count === 1;
      },
      afterTransition: async (accepted) => {
        if (!accepted) await resetPromptGenerationStatus(projectId);
      },
    });
    if (!failed) return;

    log.error("[PromptGenerationWorker] Generation failed", {
      projectId,
      auditRunId,
      error: detail,
    });

    throw error;
  } finally {
    watcher?.stop();
  }
}

let worker: Worker<PromptGenerationJobData> | null = null;

export function startPromptGenerationWorker(): Worker<PromptGenerationJobData> {
  if (worker) return worker;

  worker = new Worker<PromptGenerationJobData>(
    "prompt-generation",
    processPromptGenerationJob,
    {
      connection: getRedisConnection(),
      concurrency: 1,
      lockDuration: PROMPT_GENERATION_LOCK_MS,
      maxStalledCount: 0,
    }
  );

  worker.on("completed", (job) => {
    log.info("[PromptGenerationWorker] Job completed", { jobId: job.id });
  });

  worker.on("failed", (job, error) => {
    log.error("[PromptGenerationWorker] Job failed", {
      jobId: job?.id,
      error: error.message,
    });
    return handleDeadLetteredJob({
      job,
      queue: "prompt-generation",
      failedPhase: "PROMPTS",
      error,
    }).catch((e) =>
      log.error("[PromptGenerationWorker] dead-letter handling failed", {
        error: e instanceof Error ? e.message : String(e),
      })
    );
  });

  return worker;
}

export async function stopPromptGenerationWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
