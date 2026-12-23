import { NextResponse } from "next/server";

import { log } from "@/lib/logger";
import { withProjectOwner } from "@/lib/queue/project-work";
import {
  conflict,
  forbidden,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await getAuthSession();
  if (!session) return unauthorized();
  if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

  const { id } = await params;

  try {
    return await withProjectOwner(id, () => conflict("audit_in_progress"), async ({ db }) => {
      const project = await db.project.findFirst({
        where: { id, deletedAt: null },
        select: { id: true, graphSkipped: true, repoStatus: true },
      });
      if (!project) return notFound("Project");

      if (project.repoStatus === "INDEXING") {
        return conflict(
          "Cannot skip while indexing is in progress — wait for it to finish.",
          { canRetry: true }
        );
      }

      if (!project.graphSkipped) {
        const updated = await db.project.updateMany({
          where: { id, deletedAt: null, repoStatus: { not: "INDEXING" } },
          data: { graphSkipped: true, repoStatus: "READY_NO_GRAPH" },
        });
        if (updated.count === 0) {
          const live = await db.project.findFirst({
            where: { id, deletedAt: null },
            select: { id: true },
          });
          if (!live) return notFound("Project");
          return conflict(
            "Cannot skip while indexing is in progress — wait for it to finish.",
            { canRetry: true }
          );
        }
      }

      log.info("[GraphSkip] applied", { projectId: id, adminUserId: session.user.id });

      return success({ graphSkipped: true });
    });
  } catch (error) {
    return serverError(error, "graph-skip");
  }
}
