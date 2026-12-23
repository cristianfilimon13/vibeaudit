import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  badRequest,
  getAuthSession,
  notFound,
  parseBody,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { dismissAuditOneFailure } from "@/lib/audit/audit-one-lock";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * The failure the page shows, named by its re-audit's start (epoch ms; null
 * for a marker that has none). Another tab can replace the failure between the
 * page's last poll and the dismiss; the name keeps that newer failure.
 */
const dismissSchema = z.object({
  startedAt: z.number().int().nonnegative().nullable(),
});

/**
 * Dismiss the project's failed single-domain re-audit. The failure stays on
 * the domain page until this call or the next re-audit. The lock module removes
 * only the named failed marker, never a live re-audit's lock.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const body = await parseBody(request);
    if ("error" in body) return body.error;
    const parsed = dismissSchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true },
    });
    if (!project) return notFound("Project");

    const dismissed = await dismissAuditOneFailure(projectId, parsed.data.startedAt);
    return success({ dismissed });
  } catch (error) {
    return serverError(error, "POST /api/projects/[id]/audit-one/dismiss");
  }
}
