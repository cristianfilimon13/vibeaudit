import { Worker, Job } from "bullmq";
import { getRedisConnection } from "./client";
import { handleDeadLetteredJob } from "./dead-letter";
import { PRIOR_RUN, recordPreparationFailure } from "./preparation-failure";
import { processProjectJob, projectOwner } from "./project-work";
import { raceAbort } from "@/lib/race-abort";
import { watchRunCancellation } from "@/lib/audit/run-cancellation";
import { isAuditCanceledError } from "@/lib/audit/cancellation";
import { log } from "@/lib/logger";
import { validateEnv } from "@/lib/env";
import {
  cloneRepo,
  checkCloneMarker,
  setCloneMarker,
  localCloneExists,
  readLocalHeadSha,
  resolveLocalPath,
  getRepoSizeKb,
  checkDiskSpace,
  getCloneBaseDir,
  MAX_CLONE_SIZE_KB,
  DiskSpaceError,
} from "@/lib/github/repo-manager";
import {
  getCredentialForProject,
  SourceDisconnectedError,
} from "@/lib/github/credentials";
import { GithubRepoChangedError } from "@/lib/github/errors";
import { createUserOctokit } from "@/lib/github/client";
import { publicFailureText } from "@/lib/audit/failure-text";
import { parseGithubRepoPath } from "@/lib/audit/source-swap";
import type { RepoCloneJobData } from "./repo-clone-queue";
import { getGraphIndexQueue } from "./graph-index-queue";
import { getPromptGenerationQueue } from "./prompt-generation-queue";
import { getAuditQueue } from "./audit-queue";
import { enqueueProjectJob, readSignedJobData } from "./signing";
import { leaveIndexingAtRest } from "./project-at-rest";
import { transitionRun } from "@/lib/audit/run-transitions";
import { ACTIVE_AUDIT_STATUSES } from "@/lib/audit/run-statuses";
import { isRunCanceled } from "@/lib/audit/run-checks";
import { branchOfRun } from "@/lib/audit/run-branch";
import { projectNeedsPromptGeneration } from "@/lib/audit/prompt-generator";
import { isGithubRepoType } from "@/lib/schemas/project";
import { readRepoRootHeadSha } from "@/lib/repo/git-head";
import {
  FsWorkingCopyError,
  materializeFsWorkingCopy,
} from "@/lib/repo/fs-working-copy";

const WORKER = { worker: "RepoCloneWorker" } as const;

class RepositoryTooLargeError extends Error {
  readonly publicMessage = this.message;

  constructor() {
    super("Repository exceeds 2 GB limit — too large to clone safely.");
    this.name = "RepositoryTooLargeError";
  }
}

/**
 * A worker that stops on a cancel leaves the project at rest, so the next run
 * derives its clone or index phase again. Both writes are conditional: a project
 * that already left CLONING or INDEXING keeps its status.
 *
 * The run is canceled, and the clone itself did not fail. A cleanup error (the
 * index queue or the database cannot be read) must not reach the clone catch,
 * which would mark the project FAILED and send a failed-clone email. It is
 * logged, and the project keeps the status it has: the next launch derives the
 * clone or index phase from CLONING or INDEXING as well.
 */
async function leaveProjectAtRest(projectId: string, auditRunId?: string): Promise<void> {
  try {
    await projectOwner(projectId).db.project.updateMany({
      where: { id: projectId, repoStatus: "CLONING" },
      data: { repoStatus: "PENDING" },
    });
    await leaveIndexingAtRest(projectId);
  } catch (error) {
    log.error("[RepoCloneWorker] cancel cleanup failed", {
      projectId,
      auditRunId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// A queue outage can prevent both the enqueue and the ownership check. Only
// after this launch has failed, fall back to the database: another live run,
// a pending manual retry or an index in progress still owns INDEXING.
async function releaseFailedIndexHandoff(projectId: string): Promise<void> {
  try {
    await leaveIndexingAtRest(projectId);
  } catch (error) {
    log.warn("[RepoCloneWorker] checking index ownership in the database", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    await projectOwner(projectId).db.project.updateMany({
      where: {
        id: projectId,
        deletedAt: null,
        repoStatus: "INDEXING",
        auditRuns: { none: { deletedAt: null, status: { in: [...ACTIVE_AUDIT_STATUSES] } } },
        graphIndexRuns: { none: { status: { in: ["PENDING", "INDEXING"] } } },
      },
      data: { repoStatus: "READY" },
    }).catch((cause) => {
      log.error("[RepoCloneWorker] failed to release index handoff", {
        projectId,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    });
  }
}

/**
 * Clone (or reuse) a GitHub project's repo on `branch`. Returns `false` when the
 * project resolves to a filesystem credential and the job has nothing to do.
 */
async function cloneGithubProject(
  project: { id: string; repoType: string; repoPath: string; githubRepoId: bigint | null },
  branch: string,
  expectedHeadSha: string | null,
  signal: AbortSignal
): Promise<boolean> {
  const projectId = project.id;
  const credential = await raceAbort(getCredentialForProject(project.id), signal);
  if (credential.kind === "fs") {
    log.warn("[RepoCloneWorker] Filesystem credential resolved, skipping", {
      projectId,
    });
    return false;
  }
  if (credential.kind === "disconnected") {
    throw new SourceDisconnectedError(project.id, credential.reason);
  }

  log.info("[RepoCloneWorker] Credential resolved", {
    projectId,
    kind: credential.kind,
  });

  // Re-clone on cache miss with an advisory Redis marker.
  // Reuse the existing local clone only when BOTH the marker (a clone for this
  // exact headSha was materialized) and the local path are present — keeping
  // workers stateless: a new host / restarted worker has no local path and
  // re-clones regardless. The expected sha comes from the run (set after the
  // first clone); on the first clone it is null, so we always clone, then record
  // the marker for the sha we actually landed on. The marker outlives a move of
  // the clone to another branch, so the commit on disk must match too.
  const canReuseClone =
    expectedHeadSha !== null &&
    (await localCloneExists(project.id, signal)) &&
    (await raceAbort(checkCloneMarker(project.id, expectedHeadSha), signal)) &&
    (await readLocalHeadSha(resolveLocalPath(project), signal)) === expectedHeadSha;

  signal.throwIfAborted();
  if (canReuseClone) {
    log.info("[RepoCloneWorker] Reusing existing clone (marker + local path present)", {
      projectId,
      headSha: expectedHeadSha,
    });
  } else {
    // Resolve the reported repo size (KB) via the GitHub API for both the App
    // and PAT paths — used by the size guard and the pre-clone disk check.
    const parsed = parseGithubRepoPath(project.repoPath);
    let repoSizeKb: number | null = null;
    if (credential.kind === "app") {
      // No user is present here (watchdog, auto-start), so no access check ran.
      // The repo at the path must still be the repo the project stored: a
      // renamed repo keeps its id, a new repo that took the path does not.
      if (!parsed || project.githubRepoId === null) {
        throw new GithubRepoChangedError(project.id);
      }
      const repo = await raceAbort(getRepoSizeKb(
        credential.installationId,
        parsed.owner,
        parsed.repo
      ), signal);
      if (repo.id !== project.githubRepoId) {
        throw new GithubRepoChangedError(project.id);
      }
      repoSizeKb = repo.sizeKb;
    } else if (parsed) {
      repoSizeKb =
        (await raceAbort(createUserOctokit(credential.token).repos.get(parsed), signal)).data.size ?? null;
    }

    // Extend the 2 GB size guard to the App clone path. The
    // PAT path is already guarded at project-create time in /api/projects.
    if (
      credential.kind === "app" &&
      repoSizeKb !== null &&
      repoSizeKb > MAX_CLONE_SIZE_KB
    ) {
      log.warn("[RepoCloneWorker] App repo exceeds size limit, rejecting", {
        projectId,
        sizeKb: repoSizeKb,
      });
      throw new RepositoryTooLargeError();
    }

    // Pre-clone disk-space guard (both paths). Fails the run
    // with a disk_full error before any git operation rather than filling disk.
    if (repoSizeKb !== null) {
      await checkDiskSpace(repoSizeKb, getCloneBaseDir());
    }

    signal.throwIfAborted();
    await cloneRepo({
      signal,
      projectId: project.id,
      url: project.repoPath,
      branch,
      pat: credential.token,
    });
    const clonedSha = await readLocalHeadSha(resolveLocalPath(project), signal);
    signal.throwIfAborted();
    if (clonedSha) {
      await raceAbort(setCloneMarker(project.id, clonedSha), signal);
    }
  }
  return true;
}

export async function processRepoCloneJob(job: Job<RepoCloneJobData>, token?: string): Promise<void> {
  const { projectId, auditRunId } = readSignedJobData(job, "RepoCloneWorker");

  return processProjectJob(job, token, projectId, { ownAuditRunId: auditRunId },
    () => cloneProject(projectId, auditRunId));
}

async function cloneProject(projectId: string, auditRunId?: string) {
  const { db: prisma, signal: lockSignal } = projectOwner(projectId);
  log.info("[RepoCloneWorker] Starting clone job", { projectId, auditRunId });

  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      id: true,
      repoType: true,
      repoPath: true,
      githubRepoId: true,
      branch: true,
      userId: true,
      name: true,
      autoStartFirstAudit: true,
      ...(!auditRunId && { auditRuns: PRIOR_RUN }),
      graphSkipped: true,
    },
  });

  if (!project) {
    log.warn("[RepoCloneWorker] Project not found or deleted, skipping", { projectId });
    return;
  }

  if (auditRunId) {
    const ok = await transitionRun(auditRunId, "PREPARING_CLONE", WORKER, {
      failedPhase: null,
      errorMessage: null,
    });
    if (!ok) return;
  }

  const watcher = auditRunId ? await watchRunCancellation(auditRunId) : null;
  const signal = watcher ? AbortSignal.any([lockSignal, watcher.signal]) : lockSignal;

  const legacyAutoStart = !auditRunId && project.autoStartFirstAudit && !project.auditRuns?.length;
  let successor: "INDEX" | "PROMPTS" | "AUDIT" | undefined;
  try {
    signal.throwIfAborted();
    await prisma.project.update({
      where: { id: projectId, deletedAt: null },
      data: { repoStatus: "CLONING", repoCloneError: null },
    });
    let noCommit = false;
    // The run's own branch, not the project's main branch. A clone with no run
    // (a re-clone of the project) reads the main branch.
    const run = auditRunId
      ? await prisma.auditRun.findUnique({
          where: { id: auditRunId },
          select: { headSha: true, branch: true },
        })
      : null;
    const branch = run ? branchOfRun(run, project) : project.branch;
    signal.throwIfAborted();
    if (isGithubRepoType(project.repoType)) {
      const cloned = await cloneGithubProject(project, branch, run?.headSha ?? null, signal);
      if (!cloned) return;
    } else {
      // A filesystem project gets a fresh working copy on every run.
      // The source (possibly a read-only mount) is only read.
      const workingCopy = await materializeFsWorkingCopy({
        projectId: project.id,
        sourcePath: project.repoPath,
        branch,
      }, { signal });
      signal.throwIfAborted();
      // A source without git has no commit to index. The run audits without a
      // graph, as the graph freshness check does.
      noCommit = (await readRepoRootHeadSha(workingCopy, signal)) === null;
    }

    signal.throwIfAborted();
    const env = validateEnv();
    // The admin's graph skip and a copy with no commit keep the project at
    // READY_NO_GRAPH, and the run goes on without indexing.
    const skipGraph = project.graphSkipped || noCommit;
    if (env.AUDIT_GRAPH_INDEXING_ENABLED && !skipGraph) {
      await prisma.project.update({
        where: { id: projectId, deletedAt: null },
        data: { repoStatus: "INDEXING", repoCloneError: null },
      });
      successor = "INDEX";

      if (await isRunCanceled(auditRunId, "RepoCloneWorker")) {
        await leaveProjectAtRest(projectId, auditRunId);
        return;
      }

      if (auditRunId) {
        const ok = await transitionRun(auditRunId, "PREPARING_INDEX", WORKER);
        if (!ok) {
          await leaveProjectAtRest(projectId, auditRunId);
          return;
        }
      }
      signal.throwIfAborted();
      await enqueueProjectJob(getGraphIndexQueue(), "graph-index", {
        projectId,
        auditRunId,
        triggeredBy: "post-clone",
      });
      log.info("[RepoCloneWorker] Clone succeeded — enqueued graph-index", {
        projectId,
        auditRunId,
      });
      return;
    }

    await prisma.project.update({
      where: { id: projectId, deletedAt: null },
      data: { repoStatus: skipGraph ? "READY_NO_GRAPH" : "READY", repoCloneError: null },
    });
    log.info("[RepoCloneWorker] Clone succeeded", {
      projectId,
      ...(skipGraph ? { graph: project.graphSkipped ? "skipped" : "no commit" } : {}),
    });

    // Graph indexing is off or skipped — keep the chain moving by handing off
    // straight to prompt-generation (or, if prompts already exist from a
    // previous run, jump directly to the audit). Without this branch the
    // chain dead-ends at READY.
    if (auditRunId || legacyAutoStart) {
      successor = "PROMPTS";
      if (await isRunCanceled(auditRunId, "RepoCloneWorker")) {
        await leaveProjectAtRest(projectId, auditRunId);
        return;
      }

      // Coverage check, not status — see projectNeedsPromptGeneration. A
      // `promptGenerationStatus === "COMPLETED"` read would never re-fire
      // prompt-gen for a newly active domain.
      const needsPromptGeneration = await projectNeedsPromptGeneration(projectId);

      if (!needsPromptGeneration) {
        if (auditRunId) {
          successor = "AUDIT";
          const ok = await transitionRun(auditRunId, "PENDING", WORKER);
          if (!ok) {
            await leaveProjectAtRest(projectId, auditRunId);
            return;
          }
          signal.throwIfAborted();
          await enqueueProjectJob(
            getAuditQueue(),
            `audit-${auditRunId}`,
            { auditRunId },
            { jobId: auditRunId }
          );
          log.info(
            "[RepoCloneWorker] Clone handoff → audit (graph disabled, prompts complete)",
            { projectId, auditRunId }
          );
        }
      } else {
        if (auditRunId) {
          const ok = await transitionRun(auditRunId, "PREPARING_PROMPTS", WORKER);
          if (!ok) {
            await leaveProjectAtRest(projectId, auditRunId);
            return;
          }
        }
        signal.throwIfAborted();
        await enqueueProjectJob(getPromptGenerationQueue(), "generate-prompts", {
          projectId,
          auditRunId,
        });
        log.info(
          "[RepoCloneWorker] Clone handoff → prompt-generation (graph disabled)",
          { projectId, auditRunId }
        );
      }
    }
  } catch (error) {
    lockSignal.throwIfAborted();
    if (watcher && (watcher.signal.aborted || isAuditCanceledError(error))) {
      await leaveProjectAtRest(projectId, auditRunId);
      return;
    }
    if (successor) {
      const failed = await recordPreparationFailure({
        ...WORKER,
        project,
        auditRunId,
        legacyAutoStart,
        reason: "launch_failed",
        failedPhase: successor,
        errorMessage: publicFailureText(error, { phase: "launch", runId: auditRunId, projectId }),
        afterTransition: async (accepted) => {
          if (successor !== "INDEX") return;
          if (accepted && !auditRunId) {
            // The manual clone has no run to relaunch. Make graph/retry
            // available while keeping the successful checkout intact.
            await prisma.project.updateMany({
              where: { id: projectId, deletedAt: null, repoStatus: "INDEXING" },
              data: { repoStatus: "FAILED", graphIndexError: "Graph indexing could not start." },
            });
          } else if (accepted) await releaseFailedIndexHandoff(projectId);
          else await leaveProjectAtRest(projectId, auditRunId);
        },
      });
      if (!failed) return;
      throw error;
    }
    // The internal detail (it names the project id) goes to the log only.
    const detail = error instanceof Error ? error.message : "Unknown clone error";
    const accessCode =
      error instanceof SourceDisconnectedError
        ? error.reason
        : error instanceof GithubRepoChangedError
          ? error.code
          : null;
    const errorMessage = publicFailureText(error, { phase: "clone", runId: auditRunId, projectId });
    // The project page handles these codes. The run and email always need copy.
    const repoCloneError =
      accessCode ?? (error instanceof FsWorkingCopyError ? error.code : errorMessage);
    // Observability: disk-full clones must be distinguishable from generic
    // clone failures in logs/alerts. Emit a dedicated line before the shared
    // FAILED / failedPhase=CLONE handling below (which still runs unchanged).
    const isDiskFull =
      error instanceof DiskSpaceError ||
      (error instanceof Error && error.message.includes("disk_full"));
    if (isDiskFull) {
      log.error("[RepoClone] disk_full", {
        projectId,
        auditRunId,
        error: detail,
      });
    }
    const failed = await recordPreparationFailure({
      ...WORKER,
      project,
      auditRunId,
      legacyAutoStart,
      reason: "clone_failed",
      failedPhase: "CLONE",
      errorMessage,
      writeStep: async (tx) => {
        await tx.project.update({
          where: { id: projectId, deletedAt: null },
          data: { repoStatus: "FAILED", repoCloneError },
        });
        return true;
      },
      afterTransition: async (accepted) => {
        if (!accepted) await leaveProjectAtRest(projectId, auditRunId);
      },
    });
    if (!failed) return;
    log.error("[RepoCloneWorker] Clone failed", {
      projectId,
      auditRunId,
      error: detail,
    });
    throw error;
  } finally {
    watcher?.stop();
  }
}

let worker: Worker<RepoCloneJobData> | null = null;

export function startRepoCloneWorker(): Worker<RepoCloneJobData> {
  if (worker) return worker;

  worker = new Worker<RepoCloneJobData>("repo-clone", processRepoCloneJob, {
    connection: getRedisConnection(),
    concurrency: 1,
  });

  worker.on("completed", (job) => {
    log.info("[RepoCloneWorker] Job completed", { jobId: job.id });
  });

  worker.on("failed", (job, error) => {
    log.error("[RepoCloneWorker] Job failed", {
      jobId: job?.id,
      error: error.message,
    });
    return handleDeadLetteredJob({ job, queue: "repo-clone", failedPhase: "CLONE", error }).catch(
      (e) =>
        log.error("[RepoCloneWorker] dead-letter handling failed", {
          error: e instanceof Error ? e.message : String(e),
        })
    );
  });

  return worker;
}

export async function stopRepoCloneWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
