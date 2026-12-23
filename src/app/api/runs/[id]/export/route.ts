import type { NextRequest } from "next/server";

import { buildFilename } from "@/lib/audit-export";
import {
  buildDomainReportZip,
  compileRunExport,
  exportResultsSelect,
  exportSeverityFilter,
  formatReportDate,
} from "@/lib/audit/report-render";
import {
  badRequest,
  getAuthSession,
  notFound,
  serverError,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { auditExportQuerySchema } from "@/lib/schemas/audit-export";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: runId } = await context.params;
    const query = auditExportQuerySchema.safeParse({
      domain: request.nextUrl.searchParams.get("domain") ?? undefined,
      severity: request.nextUrl.searchParams.get("severity") ?? undefined,
    });
    if (!query.success) return badRequest("Invalid domain or severity");

    const run = await prisma.auditRun.findFirst({
      where: {
        id: runId,
        status: "COMPLETED",
        project: { userId: session.user.id, deletedAt: null },
        deletedAt: null,
      },
      select: {
        previousRunId: true,
        completedAt: true,
        phasePlan: true,
        project: { select: { name: true } },
        refinementRun: { select: { status: true } },
        results: exportResultsSelect,
      },
    });

    if (!run) return notFound("Audit run");

    log.debug("[Runs] export requested", { userId: session.user.id, runId });
    const severityFilter = exportSeverityFilter(query.data.severity);
    const reports = compileRunExport(run, {
      domain: query.data.domain,
      severities: severityFilter,
    });
    if (query.data.domain) {
      const report = reports[0];
      if (!report) return notFound("Domain report");

      const filename = buildFilename(
        run.project.name,
        report.domain,
        formatReportDate(run.completedAt),
      );
      return fileResponse(report.markdown, "text/markdown; charset=utf-8", filename);
    }

    // A filtered export can match no domain at all: say so instead of an empty zip.
    if (reports.length === 0) return notFound("Findings at the selected severities");

    const zip = await buildDomainReportZip(
      reports,
      run.project.name,
      run.completedAt,
      null,
      severityFilter,
    );
    return fileResponse(zip.content, "application/zip", zip.filename);
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/export");
  }
}

function fileResponse(body: BodyInit, contentType: string, filename: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `attachment; filename="${filename}"`,
      // The report holds the user's findings: no browser or proxy cache keeps it.
      "Cache-Control": "private, no-store",
    },
  });
}
