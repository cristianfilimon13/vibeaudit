import { NextRequest } from "next/server";

import {
  badRequest,
  conflict,
  forbidden,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { refineAuditRun } from "@/lib/audit/refinement";
import { log } from "@/lib/logger";
import { readProjectActivity } from "@/lib/audit/project-activity";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { prisma } from "@/lib/prisma";
import { branchOfRun } from "@/lib/audit/run-branch";
import { ensureFsWorkingCopy, FsWorkingCopyError } from "@/lib/repo/fs-working-copy";
import { isGithubRepoType } from "@/lib/schemas/project";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    const { id } = await context.params;
    const run = await prisma.auditRun.findFirst({
      // A deleted project keeps its runs: its run gets no re-run, so the copy
      // of its source is never rebuilt.
      where: { id, deletedAt: null, project: { deletedAt: null } },
      select: {
        id: true,
        status: true,
        branch: true,
        project: { select: { id: true, repoType: true, repoPath: true, branch: true } },
      },
    });
    if (!run) return notFound("Audit run");
    // A re-run refines a finished run again. An active run refines itself, and
    // a canceled or failed run is terminal: refinement persists nothing on it.
    if (run.status !== "COMPLETED") {
      return conflict("Refinement can only be rerun on a completed run", {
        code: "run_not_completed",
      });
    }

    const checkout = await acquireProjectLock(run.project.id);
    try {
      if (!checkout.held) return conflict("audit_in_progress");
      if (await readProjectActivity(run.project.id)) return conflict("audit_in_progress");
      // Retention may have removed the copy since the original audit.
      const { signal } = checkout;
      if (!isGithubRepoType(run.project.repoType)) {
        await ensureFsWorkingCopy({
          projectId: run.project.id,
          sourcePath: run.project.repoPath,
          branch: branchOfRun(run, run.project),
        }, { signal });
      }
      signal.throwIfAborted();
      await refineAuditRun(id, { force: true, signal });
    } finally {
      await checkout.release();
    }

    const refinementRun = await prisma.auditRefinementRun.findUnique({
      where: { auditRunId: id },
    });
    log.apiCall("Admin", "POST /api/admin/audit-runs/[id]/refinement/rerun", { userId: session.user.id, runId: id });
    return success(refinementRun);
  } catch (error) {
    if (error instanceof FsWorkingCopyError) {
      log.warn("[RefinementRerun] Working copy failed", { error: error.message });
      return badRequest(error.publicMessage, { code: error.code });
    }
    return serverError(error, "POST /api/admin/audit-runs/[id]/refinement/rerun");
  }
}
