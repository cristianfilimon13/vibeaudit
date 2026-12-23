import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  conflict,
  getAuthSession,
  parseBody,
  parseCursor,
  buildCursorPage,
  success,
  unauthorized,
  notFound,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { validateEnv } from "@/lib/env";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { auditRunTriggerSchema } from "@/lib/schemas/audit-run";
import { generateRunSlug } from "@/lib/slug/run-slug";
import { withSlugRetry, isSlugUniqueViolation } from "@/lib/slug/retry";
import { isPrismaKnownError } from "@/lib/prisma-errors";
import { enqueueForPhase } from "@/lib/queue/enqueue-for-phase";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { computeRunEstimate } from "@/lib/usage/run-estimate";
import { log } from "@/lib/logger";
import { gateLaunchSelection, resolveEngineSelection } from "@/lib/audit/launch-gate";
import { publicFailureText } from "@/lib/audit/failure-text";
import { COVERAGE_RESULT_SELECT } from "@/lib/audit/run-coverage";
import { severityOrder } from "@/lib/findings/grade";
import { liveGradesForRuns } from "@/lib/findings/live-counts";
import { effectiveDisconnectReason } from "@/lib/github/project-disconnect";
import { checkProjectGithubAccess, githubAccessErrorResponse } from "@/lib/github/repo-access";
import { findComparativeBaseline } from "@/lib/audit/run-baseline";
import { branchOfRun } from "@/lib/audit/run-branch";
import {
  BranchSourceError,
  resolveLaunchBranch,
  type LaunchBranch,
} from "@/lib/repo/project-branches";
import {
  RUN_SLOT_STATUSES,
} from "@/lib/audit/run-statuses";
import { transitionRun } from "@/lib/audit/run-transitions";
import { readAuditOneLockStrict } from "@/lib/audit/audit-one-lock";
import { allocateRunNumber } from "@/lib/audit/run-number";
import { derivePhase } from "@/lib/audit/derive-phase";
import { AuditRunStatus, Prisma } from "@/generated/prisma";

type RouteContext = { params: Promise<{ id: string }> };

const runStatusFilter = z.nativeEnum(AuditRunStatus);

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");

    const { searchParams } = request.nextUrl;
    // Keyset (cursor) pagination on (createdAt DESC, id DESC). Drops the
    // per-page count(*); stable under concurrent inserts + soft-deletes. The three
    // consumers (compare, run-switcher, project page) read `data` only, so the
    // shape change from `pagination` → `nextCursor`/`hasMore` is transparent to them.
    const { cursor, limit } = parseCursor(searchParams);
    // Optional `status` filter. The compare picker asks for COMPLETED runs: a
    // page of every status can hold no COMPLETED run when older ones exist.
    const statusRaw = searchParams.get("status");
    const status = statusRaw === null ? null : runStatusFilter.safeParse(statusRaw);
    if (status && !status.success) return badRequest("Invalid status filter");

    const where = {
      projectId,
      deletedAt: null,
      ...(status ? { status: status.data } : {}),
      // Rows strictly "after" the cursor in (createdAt DESC, id DESC) order.
      ...(cursor
        ? {
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          }
        : {}),
    };

    // take: limit + 1 — the extra row is how buildCursorPage detects hasMore.
    const rows = await prisma.auditRun.findMany({
      where,
      take: limit + 1,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        slug: true,
        runNumber: true,
        status: true,
        engine: true,
        engineModel: true,
        triggeredBy: true,
        branch: true,
        headSha: true,
        offMain: true,
        createdAt: true,
        completedAt: true,
        phasePlan: true,
        // What the coverage needs; the grade itself comes from the findings below.
        results: { where: { deletedAt: null }, select: COVERAGE_RESULT_SELECT },
        _count: {
          // Count only live results (soft-deleted supersedes would inflate the card).
          select: { results: { where: { deletedAt: null } } },
        },
      },
    });

    const { items, nextCursor, hasMore } = buildCursorPage(rows, limit);

    // The numbers of the run page: the live grade of each completed run on this
    // page. A partial run has findings but no grade and no score; a run that did
    // not complete has none of the four.
    const liveGrades = await liveGradesForRuns(
      new Map(items.filter((run) => run.status === "COMPLETED").map((run) => [run.id, run]))
    );
    const data = items.map((run) => {
      // Read for the coverage only; they are not part of the response.
      const { phasePlan: _phasePlan, results: _results, ...fields } = run;
      void _phasePlan;
      void _results;
      const live = liveGrades.get(run.id) ?? null;
      return {
        ...fields,
        overallGrade: live?.overall.grade ?? null,
        score: live?.overall.score ?? null,
        findingCount:
          live && severityOrder.reduce((sum, severity) => sum + live.overall.counts[severity], 0),
        coverage: live?.coverage ?? null,
      };
    });
    return success({ data, nextCursor, hasMore });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/runs");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");

    // The same body as the launch gate of audit-one and generate-one: the
    // stored reason, and INSTALLATION_REMOVED for a disconnect without one.
    if (project.disconnectedAt) {
      return conflict("source_disconnected", { reason: effectiveDisconnectReason(project) });
    }

    // Idempotency: if a run already holds the project's run slot (preparing,
    // running, refining, or waiting for checklist approval), return it with 200
    // so the client can navigate to its page instead of seeing an opaque 409.
    const activeRun = await prisma.auditRun.findFirst({
      where: {
        projectId,
        deletedAt: null,
        status: { in: [...RUN_SLOT_STATUSES] },
      },
      select: { id: true, slug: true, status: true },
      orderBy: { createdAt: "desc" },
    });
    if (activeRun) {
      log.info("[AuditRuns] Returning existing active run", {
        action: "return_existing",
        entity: "auditRun",
        userId: session.user.id,
        projectId,
        runId: activeRun.id,
        status: activeRun.status,
      });
      return success({
        existing: true,
        id: activeRun.id,
        slug: activeRun.slug,
        status: activeRun.status,
      });
    }

    // Cap TOCTOU: a single-domain re-audit (audit-one) shares the managed-key
    // budget but re-scores a COMPLETED run in place without creating an active run, so the
    // activeRun check above can't see it. Refuse a full launch while one is in flight so
    // the two paths are mutually exclusive and their managed spend can't overlap and
    // jointly exceed the cap (audit-one performs the symmetric active-run check).
    const auditOneState = await readAuditOneLockStrict(projectId);
    if (auditOneState.status === "auditing") {
      return conflict("A single-domain re-audit is in progress. Try again shortly.");
    }

    // Rate-limit only actual run creation: idempotent returns of an already
    // active run (poll/navigation) shouldn't burn the user's anti-flood budget.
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

    const parsed = auditRunTriggerSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    // Before any run row exists: a branch that the source does not have would
    // fail the run in PREPARING_CLONE.
    let launchBranch: LaunchBranch;
    try {
      launchBranch = await resolveLaunchBranch(project, parsed.data.branch);
    } catch (error) {
      if (error instanceof BranchSourceError) {
        return NextResponse.json(
          { error: error.message, code: error.code },
          { status: error.status }
        );
      }
      throw error;
    }

    // Comparative is opt-in: link the branch's latest completed run as
    // the comparison baseline only when the caller explicitly requested comparative.
    let previousRunId: string | null = null;
    if (parsed.data.comparative) {
      const baseline = await findComparativeBaseline(project, branchOfRun(launchBranch, project));
      previousRunId = baseline?.id ?? null;
    }

    const comparative = previousRunId !== null;
    let prevOpenFindingCount = 0;
    if (previousRunId) {
      prevOpenFindingCount = await prisma.finding.count({
        where: {
          status: { in: ["OPEN", "RESOLVED"] },
          visibleInReport: true,
          deletedAt: null, // Exclude soft-deleted from carry-forward count
          auditResult: { auditRunId: previousRunId },
        },
      });
    }

    // Only super-admins may pick the engine and the model per-request. Everyone
    // else defers to the deployment's configured backend and the client's default
    // model — NOT a hard-pinned managed API engine, so a CLI-configured deployment
    // keeps running audits on CLI instead of the credit-billed managed API.
    const selection = await resolveEngineSelection(project, session, {
      engine: parsed.data.engine,
      engineModel: parsed.data.engineModel,
    });
    if (selection instanceof NextResponse) return selection;
    const { engine, engineModel, keySource } = selection;

    // The estimate prices the engine and the model the run stores. It includes
    // the comparative reconciliation overhead, so it is computed here.
    const runEstimate = await computeRunEstimate(projectId, {
      engine,
      model: engineModel ?? undefined,
      comparative,
      prevOpenFindingCount,
    });
    const refusal = await gateLaunchSelection(project, session, selection, {
      estimatedCost: new Prisma.Decimal(runEstimate.usdEstimate),
    });
    if (refusal) return refusal;

    // Last: the local rules refuse first, so a refused launch costs no GitHub request.
    const access = await checkProjectGithubAccess(project.id);
    if (!access.ok) return githubAccessErrorResponse(access.failure);

    // The source and the reservation may have changed during the external
    // checks. The row created under the lock holds the slot until enqueue.
    const checkout = await acquireProjectLock(projectId);
    let run: Awaited<ReturnType<typeof prisma.auditRun.create>>;
    let startPhase: Awaited<ReturnType<typeof derivePhase>>;
    try {
      if (!checkout.held) return conflict("audit_in_progress");
      const { db } = checkout;
      const current = await db.project.findFirst({
        where: { id: projectId, userId: session.user.id, deletedAt: null },
      });
      if (!current) return notFound("Project");
      if (current.disconnectedAt) {
        return conflict("source_disconnected", { reason: effectiveDisconnectReason(current) });
      }
      if (current.repoType !== project.repoType || current.repoPath !== project.repoPath ||
          current.branch !== project.branch || current.useByok !== project.useByok ||
          current.installationId !== project.installationId || current.githubRepoId !== project.githubRepoId) {
        return conflict("The project changed. Refresh the page and try again.");
      }
      const reserved = await readAuditOneLockStrict(projectId);
      if (reserved.status === "auditing") return conflict("audit_in_progress");

      // Determine the starting phase from project state. If repo isn't ready yet
      // (clone/index/prompts pending), create the run in the matching PREPARING_X
      // status instead of returning 409.
      startPhase = await derivePhase(
        {
          id: project.id,
          repoType: current.repoType,
          repoStatus: current.repoStatus,
          lastIndexedSha: current.lastIndexedSha,
        },
        validateEnv().AUDIT_GRAPH_INDEXING_ENABLED
      );

      const persistDollarEstimate = engine !== "codex_cli";

      // Frozen date slug, generated at create. withSlugRetry covers a
      // same-instant `_N` race against the per-project unique constraint.
      try {
        const created = await withSlugRetry(async () => {
          const slug = await generateRunSlug({
            projectId,
            createdAt: new Date(),
            client: db,
          });
          // Allocate the per-project runNumber via the shared counter's atomic
          // UPDATE (self-committing, row-locked → concurrent creates still get distinct
          // numbers). Not wrapped in a tx with the create: a create that loses the
          // single-active-run race just leaves a gap, which is acceptable (same as arId).
          const runNumber = await allocateRunNumber(projectId, db);
          // DELETE updates this project and cancels all of its runs in one
          // transaction. If it committed first, no run can be inserted. If we
          // win the row lock, DELETE will see the new run and cancel it.
          return db.$transaction(async (tx) => {
            const owner = await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM "projects"
              WHERE id = ${projectId} AND "userId" = ${session.user.id} AND "deletedAt" IS NULL
              FOR UPDATE
            `;
            if (!owner.length) return null;
            return tx.auditRun.create({
              data: {
                projectId,
                slug,
                runNumber,
                triggeredBy: parsed.data.triggeredBy,
                engine,
                engineModel,
                keySource,
                status: startPhase.status,
                branch: launchBranch.branch,
                offMain: launchBranch.offMain,
                previousRunId,
                estimatedCostUsd: persistDollarEstimate ? runEstimate.usdEstimate : null,
                estimatedCostLowUsd: persistDollarEstimate ? runEstimate.usdLow : null,
                estimatedCostHighUsd: persistDollarEstimate ? runEstimate.usdHigh : null,
                estimatedTokens: runEstimate.estimatedTokens,
                estimateBasis: runEstimate.basis,
              },
            });
          });
        });
        if (!created) return notFound("Project");
        run = created;
      } catch (error) {
        // The partial unique index audit_runs_one_active_per_project rejected a
        // concurrent second active run for this project. This is the same outcome the
        // early `activeRun` idempotent return covers, but for the create-create race that
        // slips past it — the DB serializes the two launches and exactly one wins. Mirror
        // the idempotent return (hand back the winner) instead of surfacing a 500, and
        // because only one active run can exist the per-project cap can't be jointly
        // exceeded (the index, not a second counter, is the source of truth).
        if (isPrismaKnownError(error, "P2002") && !isSlugUniqueViolation(error)) {
          const winner = await db.auditRun.findFirst({
            where: {
              projectId,
              deletedAt: null,
              status: { in: [...RUN_SLOT_STATUSES] },
            },
            select: { id: true, slug: true, status: true },
            orderBy: { createdAt: "desc" },
          });
          if (winner) {
            log.info("[AuditRuns] Lost single-active-run race — returning winner", {
              action: "return_existing",
              entity: "auditRun",
              userId: session.user.id,
              projectId,
              runId: winner.id,
              status: winner.status,
            });
            return success({
              existing: true,
              id: winner.id,
              slug: winner.slug,
              status: winner.status,
            });
          }
          // The conflicting active run terminated between the unique violation and this
          // lookup, so there is no winner to hand back. This is a transient race, not a
          // server fault — ask the client to retry (the next attempt will create cleanly)
          // rather than surfacing a 500.
          log.warn("[AuditRuns] Single-active-run conflict cleared before lookup — transient", {
            action: "trigger",
            entity: "auditRun",
            userId: session.user.id,
            projectId,
          });
          return conflict("A run was just changing state for this project. Please retry.");
        }
        throw error;
      }
    } finally {
      await checkout.release();
    }

    try {
      await enqueueForPhase(
        startPhase.status,
        projectId,
        run.id,
        request.headers.get("x-request-id") ?? undefined
      );
    } catch (enqueueError) {
      // Roll back the just-created run via the transition guard rather than a
      // bare update, keeping the "every status mutation goes through transitionRun"
      // invariant. The run is freshly created in an active phase, so FAILED applies.
      const rolledBack = await transitionRun(run.id, "FAILED", { worker: "RunsRoute" }, {
        failedPhase: startPhase.failedPhase,
        errorMessage: publicFailureText(enqueueError, { phase: "launch", runId: run.id, projectId }),
        completedAt: new Date(),
      });
      if (!rolledBack) {
        log.warn("[AuditRuns] Enqueue-failure rollback no-op; run left non-FAILED (watchdog will recover)", {
          userId: session.user.id,
          projectId,
          runId: run.id,
          target: "FAILED",
        });
      }
      log.error("[AuditRuns] Failed to enqueue", {
        userId: session.user.id,
        projectId,
        runId: run.id,
        phase: startPhase.status,
      });
      throw enqueueError;
    }

    log.info("[AuditRuns] Triggered", {
      action: "trigger",
      entity: "auditRun",
      userId: session.user.id,
      projectId,
      runId: run.id,
      engine,
      keySource,
      branch: launchBranch.branch,
      offMain: launchBranch.offMain,
    });

    return success(run, 201);
  } catch (error) {
    return serverError(error, "POST /api/projects/[id]/runs");
  }
}

