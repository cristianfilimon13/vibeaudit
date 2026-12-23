import type { NextRequest } from "next/server";

import {
  badRequest,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { countExportSeverities } from "@/lib/audit/report-render";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { auditExportDomainSchema } from "@/lib/schemas/audit-export";

type RouteContext = { params: Promise<{ id: string }> };

// The severity counts of the set `GET /api/runs/[id]/export` lists. The
// download dialog shows them and disables a severity with 0 findings.
// `?domain=` counts one domain, like the export's `?domain=`.
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: runId } = await context.params;
    const rawDomain = request.nextUrl.searchParams.get("domain");
    const domain = auditExportDomainSchema.optional().safeParse(rawDomain ?? undefined);
    if (!domain.success) return badRequest("Invalid domain");

    // Same run scope and same result/finding filters as the export route.
    const run = await prisma.auditRun.findFirst({
      where: {
        id: runId,
        status: "COMPLETED",
        project: { userId: session.user.id, deletedAt: null },
        deletedAt: null,
      },
      select: {
        refinementRun: { select: { status: true } },
        results: {
          where: {
            deletedAt: null,
            ...(domain.data ? { auditPrompt: { domain: domain.data } } : {}),
          },
          select: {
            id: true,
            createdAt: true,
            auditPrompt: { select: { domain: true } },
            findings: {
              where: { deletedAt: null },
              select: { severity: true, reviewedSeverity: true, visibleInReport: true },
            },
          },
        },
      },
    });

    if (!run) return notFound("Audit run");

    log.debug("[Runs] export severity counts requested", { userId: session.user.id, runId });
    return success({ counts: countExportSeverities(run) });
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/export/severity-counts");
  }
}
