import { readProjectActivity } from "@/lib/audit/project-activity";
import { withProjectOwner } from "@/lib/queue/project-work";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { isPrismaKnownError } from "@/lib/prisma-errors";
import {
  conflict,
  getAuthSession,
  success,
  unauthorized,
  notFound,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { validateEnv } from "@/lib/env";
import { enqueueManualClone, isManualCloneHeld } from "@/lib/queue/repo-clone-queue";
import {
  getCredentialForProject,
  MissingPatError,
} from "@/lib/github/credentials";
import {
  checkProjectGithubAccess,
  githubAccessErrorResponse,
} from "@/lib/github/repo-access";
import { isGithubRepoType } from "@/lib/schemas/project";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const limited = await enforceUserRateLimit(session.user.id, "repo-clone", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_CLONE_PER_MIN,
    });
    if (limited) return limited;

    const { id } = await context.params;

    const owned = { id, userId: session.user.id, deletedAt: null };
    // Check access before attempting recovery, which can update the project.
    const visible = await prisma.project.findFirst({ where: owned, select: { id: true } });
    if (!visible) return notFound("Project");

    return await withProjectOwner(id, () => conflict("audit_in_progress"), async ({ db }) => {
      const project = await db.project.findFirst({
        where: owned,
        select: { id: true, repoType: true, updatedAt: true },
      });
      if (!project) return notFound("Project");
      if (!isGithubRepoType(project.repoType)) {
        return badRequest("Clone is only available for GitHub projects");
      }

      const where = { ...owned, updatedAt: project.updatedAt };
      const activity = await readProjectActivity(id);
      if (activity) return conflict("audit_in_progress", { auditRunId: activity.auditRunId });

      // The queue and the runs say whether a clone is in progress, not
      // repoStatus: a crash or a cancel can leave repoStatus at CLONING, and
      // reading it would block this route for good.
      if (await isManualCloneHeld(project.id)) {
        return conflict("A clone is already in progress for this project", {
          code: "clone_in_progress",
        });
      }

      // The clone reads the repository for the user: a GitHub App project must
      // pass the access check before the project changes or the job is queued.
      // The check runs before the credential, as on the launch and the re-check:
      // only the check reads the path, so a path that now holds another repository
      // gets the same code here.
      const access = await checkProjectGithubAccess(project.id);
      if (!access.ok) return githubAccessErrorResponse(access.failure);

      try {
        const credential = await getCredentialForProject(project.id);
        if (credential.kind === "disconnected") {
          return conflict(credential.reason);
        }
      } catch (error) {
        if (error instanceof MissingPatError) {
          return badRequest("No GitHub token configured");
        }
        throw error;
      }

      // A worker cannot start until this session releases the project.
      // A refused enqueue therefore leaves the previous status untouched.
      const current = await db.project.findFirst({ where, select: { id: true } });
      if (!current) return conflict("The project changed. Refresh the page and try again.");
      await enqueueManualClone(id);
      // Settings can change updatedAt while Redis accepts the job. The project
      // lock still protects its source; keep the deletion guard on this write.
      await db.project.update({
        where: owned,
        data: { repoStatus: "PENDING", repoCloneError: null },
      });

      log.info("[Projects] Clone retry enqueued", {
        userId: session.user.id,
        projectId: id,
      });

      return success({ repoStatus: "PENDING" });
    });
  } catch (error) {
    if (isPrismaKnownError(error, "P2025")) {
      return conflict("The project changed. Refresh the page and try again.");
    }
    return serverError(error, "POST /api/projects/[id]/clone");
  }
}
