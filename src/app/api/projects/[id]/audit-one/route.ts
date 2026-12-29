import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  notFound,
  badRequest,
  conflict,
  serverError,
} from "@/lib/api/helpers";
import {
  acquireAuditOneLock,
  readAuditOneLock,
  releaseAuditOneLock,
} from "@/lib/audit/audit-one-lock";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { validateEnv } from "@/lib/env";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { getAuditQueue } from "@/lib/queue/audit-queue";
import { gateLaunchSelection, resolveEngineSelection } from "@/lib/audit/launch-gate";
import { isCliEngine, isOpenRouterEngine, modelForDomain } from "@/lib/audit/engine-helpers";
import { checkProjectGithubAccess, githubAccessErrorResponse } from "@/lib/github/repo-access";
import { branchOfRun } from "@/lib/audit/run-branch";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";
import { AuditDomain, Prisma } from "@/generated/prisma";
import { estimateDomainMatchOverhead, estimateJobCost } from "@/lib/usage/enforce";
import { computeModelEstimate } from "@/lib/usage/run-estimate";
import { auditEngineEnum } from "@/lib/schemas/audit-run";
import { isGithubRepoType } from "@/lib/schemas/project";
import { isGitSource } from "@/lib/repo/fs-working-copy";
import { LAST_COMPLETED_RUN_ARGS } from "@/lib/findings/live-counts";
import { log } from "@/lib/logger";
import { z } from "zod";

const VALID_DOMAINS = Object.values(AuditDomain);

const schema = z.object({
  domain: z.string().refine((d) => VALID_DOMAINS.includes(d as AuditDomain), {
    message: "Invalid domain",
  }),
  // The run to re-score: the one on screen. Without it, the latest COMPLETED run.
  runId: z.string().trim().min(1).optional(),
  engine: auditEngineEnum.optional(),
  engineModel: z.string().trim().min(1).optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

// The worker re-audits a filesystem project at its working copy. For
// a git source that is the last commit of the branch, so an uncommitted fix
// comes back unchanged: the response says so.
function gitSourceNotice(branch: string): string {
  return `The source is a git repository, so the re-audit reads the last commit on branch "${branch}". Uncommitted changes are not included: commit your fix, then re-audit.`;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true, useByok: true },
    });
    if (!project) return notFound("Project");

    const state = await readAuditOneLock(projectId);

    if (state.status === "failed") {
      // Every read reports the failure. It stays until the next re-audit
      // replaces it or the user dismisses it (POST .../audit-one/dismiss).
      // The domain page shows it only on the run it re-scored (`runId`).
      return success({
        status: "failed",
        domain: state.domain,
        error: state.error,
        runId: state.runId,
        startedAt: state.startedAt,
        failedAt: state.failedAt,
      });
    }

    if (state.status === "auditing") {
      // The domain page shows the timer and the re-audit's steps from these, on
      // the run that is re-scored.
      return success({
        status: "auditing",
        domain: state.domain,
        runId: state.runId,
        startedAt: state.startedAt,
        elapsed: state.elapsed,
        phase: state.phase,
        phaseElapsed: state.phaseElapsed,
      });
    }

    return success({ status: "idle" });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/audit-one");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true, useByok: true, repoType: true, repoPath: true, branch: true, installationId: true, githubRepoId: true },
    });
    if (!project) return notFound("Project");

    const rateLimited = await enforceUserRateLimit(
      session.user.id,
      "audit-trigger",
      {
        windowMs: 60_000,
        maxRequests: validateEnv().RATE_LIMIT_AUDIT_TRIGGER_PER_MIN,
      }
    );
    if (rateLimited) return rateLimited;

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = schema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const domain = parsed.data.domain as AuditDomain;

    // Before the cost gate: a run that is not this project's answers 404, not 402.
    const namedRunId = parsed.data.runId;
    const namedRun = namedRunId
      ? await prisma.auditRun.findFirst({
          where: { id: namedRunId, projectId, deletedAt: null },
          select: { id: true, branch: true, status: true, engine: true, engineModel: true },
        })
      : null;
    if (namedRunId && !namedRun) return notFound("Audit run");
    if (namedRun && namedRun.status !== "COMPLETED") {
      return conflict(
        "This run is not complete, so its domains can't be re-audited. Finish this run or start a new audit."
      );
    }

    // Only super-admins may pick the engine and the model per-request. Everyone
    // else defers to the deployment's configured backend and the client's default
    // model — NOT a hard-pinned managed API engine, which would bill credits even
    // on a CLI-configured deployment and break re-audits there.
    const selection = await resolveEngineSelection(project, session, {
      engine: parsed.data.engine,
      engineModel: parsed.data.engineModel,
    });
    if (selection instanceof NextResponse) return selection;
    const { engine, keySource } = selection;

    // audit-one re-scores one domain of a COMPLETED report in place (the run
    // stays COMPLETED): the run the request names, else the one behind the
    // project's grade. Resolve the report before pricing the worker's model.
    const targetRun =
      namedRun ??
      (await prisma.auditRun.findFirst({
        where: { projectId, ...LAST_COMPLETED_RUN_ARGS.where },
        orderBy: LAST_COMPLETED_RUN_ARGS.orderBy,
        select: { id: true, branch: true, engine: true, engineModel: true },
      }));
    if (!targetRun) {
      // Nothing to re-score. Don't spin up a fresh single-domain RUNNING run here: the
      // watchdog would recover a stalled one as a *full* audit (losing the single-domain
      // intent and the AUDIT_SINGLE cap basis the gate validated). In practice audit-one
      // is only reachable from a completed run's report page, so this is a guard.
      return conflict("Run a full audit before re-auditing a single domain");
    }

    const model = modelForDomain(engine, selection.engineModel, targetRun);
    // Pin the CLI snapshot in the job. OpenRouter keeps the distinction between
    // an explicit pick and inheriting the report's model.
    const engineModel = isCliEngine(engine) ? model : selection.engineModel;

    // Only OpenRouter needs the dynamic per-model estimate; every other engine
    // uses the flat single-domain table cost.
    const auditEstimate = isOpenRouterEngine(engine)
      ? new Prisma.Decimal(
          (
            await computeModelEstimate({
              engine,
              model: model ?? undefined,
              domainCount: 1,
              comparative: false,
            })
          ).usdEstimate
        )
      : estimateJobCost("AUDIT_SINGLE");

    const refusal = await gateLaunchSelection(project, session, { engine, engineModel, keySource }, {
      estimatedCost: auditEstimate.plus(estimateDomainMatchOverhead()),
    });
    if (refusal) return refusal;

    // Last: the local rules refuse first, so a refused launch costs no GitHub request.
    const access = await checkProjectGithubAccess(project.id);
    if (!access.ok) return githubAccessErrorResponse(access.failure);

    // The job rebuilds the working copy from the source, so the source tells a
    // git repo from a plain folder: the copy on disk can be gone (retention)
    // or older than the source.
    const readsGitSource =
      !isGithubRepoType(project.repoType) && (await isGitSource(project.repoPath));

    const checkout = await acquireProjectLock(projectId);
    let lockToken: string | null = null;
    try {
      if (!checkout.held) return conflict("audit_in_progress");
      const current = await checkout.db.project.findFirst({
        where: { id: projectId, userId: session.user.id, deletedAt: null },
        select: { useByok: true, repoType: true, repoPath: true, branch: true, disconnectedAt: true, installationId: true, githubRepoId: true },
      });
      if (!current) return notFound("Project");
      if (current.disconnectedAt) return conflict("source_disconnected");
      if (current.repoType !== project.repoType || current.repoPath !== project.repoPath ||
          current.branch !== project.branch || current.useByok !== project.useByok ||
          current.installationId !== project.installationId || current.githubRepoId !== project.githubRepoId) {
        return conflict("The project changed. Refresh the page and try again.");
      }

      // The full-run route holds this same lock across its reservation check
      // and create. A waiting checklist occupies the slot too.
      const activeRun = await checkout.db.auditRun.findFirst({
        where: { projectId, deletedAt: null, status: { in: [...RUN_SLOT_STATUSES] } },
        select: { id: true },
      });
      if (activeRun) return conflict("audit_in_progress", { auditRunId: activeRun.id });

      lockToken = await acquireAuditOneLock(projectId, {
        domain,
        userId: session.user.id,
        runId: targetRun.id,
      });
      if (!lockToken) return conflict("audit_in_progress");
      checkout.signal.throwIfAborted();
    } catch (error) {
      if (lockToken) await releaseAuditOneLock(projectId, lockToken);
      throw error;
    } finally {
      await checkout.release();
    }

    // Execute the single-domain re-audit on the durable BullMQ queue/worker
    // instead of fire-and-forget in this web process — that would orphan the run
    // and lose the spend if the web process restarted mid-LLM-call. The worker
    // gets the target run resolved above as an explicit target.
    const runId = targetRun.id;
    const notice = readsGitSource
      ? gitSourceNotice(branchOfRun(targetRun, project))
      : undefined;

    try {
      // Deterministic jobId so BullMQ deduplicates a duplicate same-(run, domain)
      // re-audit for the whole queue-wait + run window — independent of the Redis
      // lock TTL, which can expire while this job waits behind a long full audit on
      // the concurrency-1 queue. removeOnComplete/Fail frees the id once it finishes
      // so a later legitimate re-audit of the same domain can enqueue again.
      await getAuditQueue().add(
        `audit-one-${runId}-${domain}`,
        {
          auditRunId: runId,
          singleDomain: domain,
          engine,
          engineModel,
          keySource,
          auditOneLockToken: lockToken,
          auditOneUserId: session.user.id,
        },
        {
          jobId: `audit-one-${runId}-${domain}`,
          removeOnComplete: true,
          removeOnFail: true,
        }
      );
    } catch (error) {
      // Roll back the lock so the project isn't wedged "auditing" with no job.
      await releaseAuditOneLock(projectId, lockToken);
      throw error;
    }

    log.info("[AuditOne] Enqueued single-domain re-audit", {
      userId: session.user.id,
      projectId,
      runId,
      domain,
      engine,
      keySource,
    });

    return success({ runId, domain, status: "auditing", ...(notice ? { notice } : {}) }, 202);
  } catch (error) {
    return serverError(error, "POST /api/projects/[id]/audit-one");
  }
}
