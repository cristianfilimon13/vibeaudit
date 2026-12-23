import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  success,
  unauthorized,
  serverError,
} from "@/lib/api/helpers";
import { ACTIVE_AUDIT_STATUSES } from "@/lib/audit/run-statuses";
import { log } from "@/lib/logger";

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const runs = await prisma.auditRun.findMany({
      where: {
        deletedAt: null,
        status: { in: [...ACTIVE_AUDIT_STATUSES] },
        project: {
          userId: session.user.id,
          deletedAt: null,
        },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: {
        id: true,
        slug: true,
        projectId: true,
        status: true,
        createdAt: true,
        project: { select: { slug: true, name: true } },
      },
    });

    log.info("[AuditRuns] List active", {
      action: "list_active",
      entity: "auditRun",
      userId: session.user.id,
      count: runs.length,
    });

    return success({
      runs: runs.map((run) => ({
        id: run.id,
        slug: run.slug,
        projectId: run.projectId,
        projectSlug: run.project.slug,
        projectName: run.project.name,
        status: run.status,
        createdAt: run.createdAt,
      })),
    });
  } catch (error) {
    return serverError(error, "GET /api/audit-runs/active");
  }
}
