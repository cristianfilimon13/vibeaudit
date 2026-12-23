import { NextRequest, NextResponse } from "next/server";
import { getAuthSession, notFound, serverError, success, unauthorized } from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { BranchSourceError, listProjectBranches } from "@/lib/repo/project-branches";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * The branches of a project, for the branch picker of "Run audit". It returns
 * branch names only, never a credential.
 */
export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;
    const project = await prisma.project.findFirst({
      where: { id, userId: session.user.id, deletedAt: null },
      select: { id: true, repoPath: true, branch: true },
    });
    if (!project) return notFound("Project");

    const result = await listProjectBranches(project);
    log.apiCall("Projects", "GET /api/projects/[id]/branches", {
      userId: session.user.id,
      projectId: project.id,
      count: result.branches.length,
    });
    return success(result);
  } catch (error) {
    if (error instanceof BranchSourceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    return serverError(error, "GET /api/projects/[id]/branches");
  }
}
