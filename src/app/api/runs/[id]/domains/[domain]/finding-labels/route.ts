import type { NextRequest } from "next/server";
import {
  badRequest,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { loadDomainFindingLabels } from "@/lib/audit/domain-match/compare";
import { auditExportDomainSchema } from "@/lib/schemas/audit-export";

type RouteContext = { params: Promise<{ id: string; domain: string }> };

/** New / Still there labels for the live findings of a re-audited domain. */
export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: runId, domain: rawDomain } = await context.params;
    const domain = auditExportDomainSchema.safeParse(rawDomain);
    if (!domain.success) return badRequest("Invalid domain");

    const labels = await loadDomainFindingLabels({
      userId: session.user.id,
      runId,
      domain: domain.data,
    });
    return labels ? success(labels) : notFound("Domain finding labels");
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/domains/[domain]/finding-labels");
  }
}
