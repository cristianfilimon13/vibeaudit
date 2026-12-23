import type { NextRequest } from "next/server";

import {
  conflict,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await params;
    log.apiCall("GitHubInstallations", "DELETE", {
      userId: session.user.id,
      installationId: id,
    });

    const installation = await prisma.githubInstallation.findFirst({
      where: { id, userId: session.user.id, deletedAt: null },
      select: { id: true },
    });
    if (!installation) return notFound("GitHub installation");

    // Only the user's own projects hold the installation; another user's
    // project on the same installation is not this user's to know about.
    const linkedProjects = await prisma.project.count({
      where: {
        installationId: installation.id,
        userId: session.user.id,
        deletedAt: null,
        disconnectedAt: null,
      },
    });
    if (linkedProjects > 0) {
      return conflict("installation_has_active_projects", {
        linkedProjects,
      });
    }

    await prisma.githubInstallation.update({
      where: { id: installation.id },
      data: { deletedAt: new Date() },
    });

    return success({ deleted: true });
  } catch (error) {
    return serverError(
      error,
      "DELETE /api/integrations/github/installations/[id]"
    );
  }
}
