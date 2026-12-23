import { NextRequest } from "next/server";

import {
  forbidden,
  getAuthSession,
  notFound,
  parsePagination,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    const { id } = await context.params;
    const { page, limit, skip } = parsePagination(request.nextUrl.searchParams);

    const run = await prisma.auditRun.findFirst({
      where: { id, deletedAt: null },
      include: {
        refinementRun: true,
      },
    });

    if (!run) return notFound("Audit run");

    const [findings, total] = await Promise.all([
      prisma.finding.findMany({
        where: {
          deletedAt: null, // Exclude soft-deleted (superseded) findings
          auditResult: {
            auditRunId: id,
          },
        },
        include: {
          auditResult: {
            select: {
              auditPrompt: { select: { domain: true, name: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.finding.count({
        where: {
          deletedAt: null, // Exclude soft-deleted (superseded) findings
          auditResult: {
            auditRunId: id,
          },
        },
      }),
    ]);

    log.debug("[Admin] refinement fetched", { userId: session.user.id, runId: id });
    return success({
      refinementRun: run.refinementRun,
      findings: findings.map((finding) => ({
        ...finding,
        domain: finding.auditResult.auditPrompt.domain,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return serverError(error, "GET /api/admin/audit-runs/[id]/refinement");
  }
}
