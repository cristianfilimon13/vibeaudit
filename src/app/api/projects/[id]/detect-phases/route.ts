import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  success,
  unauthorized,
  notFound,
  badRequest,
  conflict,
  serverError,
  serviceUnavailable,
} from "@/lib/api/helpers";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { isOpenRouterEngine, isPlatformBilledEngine } from "@/lib/audit/engine-helpers";
import {
  gateLaunchSelection,
  resolveEngineSelection,
  type LaunchSelection,
} from "@/lib/audit/launch-gate";
import { getAuditModel } from "@/lib/audit/models";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { computeOpenRouterCost } from "@/lib/audit/openrouter-pricing";
import { detectAuditPhases } from "@/lib/audit/phase-detector";
import { readProjectActivity } from "@/lib/audit/project-activity";
import { validateEnv } from "@/lib/env";
import { CloneRebuildError, ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { checkProjectGithubAccess, githubAccessErrorResponse } from "@/lib/github/repo-access";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { ensureFsWorkingCopy, FsWorkingCopyError } from "@/lib/repo/fs-working-copy";
import { isGithubRepoType } from "@/lib/schemas/project";
import { parseProjectConfig } from "@/lib/schemas/project-config";
import { estimateCost, P90_TOKENS } from "@/lib/usage/pricing";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

// Fast local status for polling. The project lock also excludes a detection
// started in another web process.
const detecting = new Map<string, { startedAt: number }>();

/**
 * The cost of one detection on the selection's engine: the OpenRouter price of
 * its model on OpenRouter, else the price table at the instance's audit model,
 * the model an Anthropic call runs. A CLI detection is never capped, so its
 * price is not read.
 */
async function estimateDetectionCost(selection: LaunchSelection): Promise<Prisma.Decimal> {
  const { input, output } = P90_TOKENS.PHASE_DETECTION;
  if (isOpenRouterEngine(selection.engine)) {
    return computeOpenRouterCost(
      selection.engineModel ?? defaultOpenRouterModelId(),
      input,
      output
    );
  }
  return estimateCost(getAuditModel(), input, output);
}

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true, config: true },
    });
    if (!project) return notFound("Project");

    const active = detecting.get(projectId);
    if (active) {
      return success({
        status: "detecting",
        elapsed: Math.round((Date.now() - active.startedAt) / 1000),
      });
    }

    const config = parseProjectConfig(project.config);
    const phases = config.auditPhases ?? null;

    return success({
      status: phases ? "detected" : "none",
      phases,
    });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/detect-phases");
  }
}

export async function POST(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true, useByok: true, repoType: true, repoPath: true, branch: true },
    });
    if (!project) return notFound("Project");

    // A detection is a paid model call. It has its own bucket, so detecting
    // never uses up the re-check limit.
    const rateLimited = await enforceUserRateLimit(session.user.id, "detect-phases", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_RECHECK_PER_MIN,
    });
    if (rateLimited) return rateLimited;

    // The runner reads the phases once, when the audit starts, and the run page
    // reads `currentPhase` against the stored phases: new phases during a run
    // would name the wrong domain as the one in progress. A single-domain
    // re-audit reads them too, and no run status shows it.
    const activity = await readProjectActivity(project.id);
    if (activity) {
      // A re-audit with no known run has an empty id: the body then names no run.
      return conflict(
        "audit_in_progress",
        activity.auditRunId ? { auditRunId: activity.auditRunId } : undefined
      );
    }

    // The detection reads the repository for the user: a GitHub App project
    // must pass the access check first. Every other source passes it.
    const access = await checkProjectGithubAccess(project.id);
    if (!access.ok) return githubAccessErrorResponse(access.failure);

    // A detection already runs: answer "detecting" before the cap check. The
    // running detection's own spend can fill the cap, and a 402 would then read
    // as if the detection had stopped.
    if (detecting.has(projectId)) {
      return success({ status: "detecting" }, 200);
    }

    // The detection runs where a launch of the project would: the deployment's
    // engine, on the user's key for a BYOK project. A detection on the instance
    // key must fit the project's cap; the CLI and the user's key are priced at
    // nothing, because the cap does not bound them.
    const selection = await resolveEngineSelection(project, session, {});
    if (selection instanceof NextResponse) return selection;
    const capBound =
      isPlatformBilledEngine(selection.engine) && selection.keySource === "managed";
    const refusal = await gateLaunchSelection(project, session, selection, {
      estimatedCost: capBound ? await estimateDetectionCost(selection) : undefined,
    });
    if (refusal) return refusal;

    // No await between this check and the mark below: two requests that both
    // passed the checks above start one detection.
    if (detecting.has(projectId)) {
      return success({ status: "detecting" }, 200);
    }
    // Marked before the working copy await: a second request during the copy
    // must see "detecting", not start a second detection.
    detecting.set(projectId, { startedAt: Date.now() });

    let checkout: Awaited<ReturnType<typeof acquireProjectLock>> | undefined;
    let started = false;
    try {
      const lock = await acquireProjectLock(projectId);
      checkout = lock;
      if (!lock.held) return conflict("audit_in_progress");
      // A launch may have won the slot during the access and cap checks.
      const current = await readProjectActivity(projectId);
      if (current) {
        return conflict("audit_in_progress",
          current.auditRunId ? { auditRunId: current.auditRunId } : undefined);
      }

      const { signal } = lock;
      let localPath: string;
      if (isGithubRepoType(project.repoType)) {
        await ensureSafeClone(project, signal);
        localPath = resolveLocalPath(project);
      } else {
        localPath = await ensureFsWorkingCopy({
          projectId: project.id,
          sourcePath: project.repoPath,
          branch: project.branch,
        }, { signal });
      }

      signal.throwIfAborted();
      void detectAuditPhases(projectId, localPath, {
        userId: session.user.id,
        engine: selection.engine,
        engineModel: selection.engineModel,
        keySource: selection.keySource,
        signal,
      })
        .then((result) => {
          log.info("[DetectPhases] Completed", {
            userId: session.user.id,
            projectId,
            engine: selection.engine,
            phaseCount: result.phases.length,
          });
        })
        .finally(() => {
          detecting.delete(projectId);
          return lock.release();
        })
        .catch((error) => {
          log.error("[DetectPhases] Failed", {
            projectId,
            error: error instanceof Error ? error.message : String(error),
          });
        });

      started = true;
      return success({ status: "detecting" }, 202);
    } finally {
      if (!started) {
        detecting.delete(projectId);
        await checkout?.release();
      }
    }
  } catch (error) {
    if (error instanceof FsWorkingCopyError) {
      log.warn("[DetectPhases] Working copy failed", { error: error.message });
      return badRequest(error.publicMessage, { code: error.code });
    }
    if (error instanceof CloneRebuildError) {
      return serviceUnavailable(error.message, { code: error.code });
    }
    return serverError(error, "POST /api/projects/[id]/detect-phases");
  }
}
