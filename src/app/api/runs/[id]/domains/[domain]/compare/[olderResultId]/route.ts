import type { NextRequest } from "next/server";
import {
  badRequest,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { loadDomainCompare } from "@/lib/audit/domain-match/compare";
import { auditExportDomainSchema } from "@/lib/schemas/audit-export";

type RouteContext = { params: Promise<{ id: string; domain: string; olderResultId: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: runId, domain: rawDomain, olderResultId } = await context.params;
    const domain = auditExportDomainSchema.safeParse(rawDomain);
    if (!domain.success) return badRequest("Invalid domain");

    const comparison = await loadDomainCompare({
      userId: session.user.id,
      runId,
      domain: domain.data,
      olderResultId,
    });
    return comparison ? success(comparison) : notFound("Domain comparison");
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/domains/[domain]/compare/[olderResultId]");
  }
}
