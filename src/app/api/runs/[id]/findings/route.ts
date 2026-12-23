import { NextRequest } from "next/server";
import { z } from "zod";
import { AuditDomain } from "@/generated/prisma";
import {
  badRequest,
  getAuthSession,
  parsePagination,
  success,
  unauthorized,
  notFound,
  serverError,
} from "@/lib/api/helpers";
import { newestResultPerDomain } from "@/lib/audit/run-coverage";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { MARK_ORIGIN_SELECT, visibleMarkOrigin } from "@/lib/findings/mark-origin";
import { readRecheckMeta } from "@/lib/findings/recheck-meta";
import { findingQuerySchema } from "@/lib/schemas/finding-query";

type RouteContext = { params: Promise<{ id: string }> };

const severityEnum = z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"]);
const statusEnum = z.enum(["OPEN", "RESOLVED", "FIXED", "FALSE_POSITIVE", "ACCEPTED_RISK"]);
const sourceEnum = z.enum(["LLM", "STATIC_ANALYZER", "CHECKLIST"]);
const domainEnum = z.nativeEnum(AuditDomain);

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: runId } = await context.params;

    const run = await prisma.auditRun.findFirst({
      where: {
        id: runId,
        project: { userId: session.user.id, deletedAt: null },
        deletedAt: null,
      },
      include: {
        results: {
          // No limit: a cut could drop the only result of a domain.
          where: { deletedAt: null },
          select: { id: true, createdAt: true, auditPrompt: { select: { domain: true } } },
        },
      },
    });
    if (!run) return notFound("Audit run");

    const { searchParams } = request.nextUrl;
    // This list intentionally stays on OFFSET pagination (not cursor). It is
    // the report view — ordered severity-first (not by createdAt) and the client
    // collects every page using `pagination.total` to know when to stop. A keyset
    // cursor on (createdAt,id) would lose the severity ordering and drop the `total`
    // the consumer relies on. Cursor pagination applies only to list surfaces
    // ordered by createdAt that render headers/counts (the runs list); see the runs
    // GET handler. Findings rows are also full report content (description/snippet),
    // so there are no large columns to project away here.
    const { page, limit, skip } = parsePagination(searchParams);
    const query = findingQuerySchema.safeParse({
      includeHidden: searchParams.get("includeHidden") ?? undefined,
    });
    const includeHidden = query.success ? query.data.includeHidden && session.user.isSuperAdmin : false;

    const severityRaw = searchParams.get("severity");
    const statusRaw = searchParams.get("status");
    const domainRaw = searchParams.get("domain");
    const sourceRaw = searchParams.get("source");

    const severity = severityRaw ? severityEnum.safeParse(severityRaw) : null;
    const status = statusRaw ? statusEnum.safeParse(statusRaw) : null;
    const domain = domainRaw ? domainEnum.safeParse(domainRaw) : null;
    const source = sourceRaw ? sourceEnum.safeParse(sourceRaw) : null;
    if (sourceRaw && !source?.success) {
      return badRequest("Invalid source filter");
    }

    // The newest result stands for its domain, like in the run detail. The scope
    // sits in the query, so the findings of a replaced result fill no page and
    // do not count in the total.
    const resultIds = newestResultPerDomain(run.results)
      .filter((result) => !domain?.success || result.auditPrompt.domain === domain.data)
      .map((result) => result.id);

    const where = {
      auditResultId: { in: resultIds },
      deletedAt: null, // Never list soft-deleted findings
      ...(!includeHidden ? { visibleInReport: true } : {}),
      ...(severity?.success && { severity: severity.data }),
      ...(status?.success && { status: status.data }),
      ...(source?.success && { source: source.data }),
    };

    const [data, total] = await Promise.all([
      prisma.finding.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ severity: "asc" }, { createdAt: "desc" }],
        omit: { markMovedFromId: true },
        include: {
          ...MARK_ORIGIN_SELECT,
          auditResult: {
            select: {
              auditPrompt: { select: { domain: true, name: true } },
            },
          },
          acceptedRisk: {
            select: { arId: true, title: true },
            where: { deletedAt: null },
          },
          analyzerRun: {
            select: {
              id: true,
              analyzerId: true,
              analyzerVersion: true,
              status: true,
              durationMs: true,
            },
          },
        },
      }),
      prisma.finding.count({ where }),
    ]);

    log.debug("[Runs] findings fetched", { userId: session.user.id, runId });
    return success({
      data: data.map((finding) => {
        // Findings are already redacted at rest — serve them directly.
        const base = includeHidden ? finding : stripQualityFields(finding);
        // `recheck` is derived from sourceMetadata so the client never parses the
        // JSON column itself. Not a quality field — survives stripQualityFields.
        return {
          ...base,
          recheck: readRecheckMeta(finding.sourceMetadata),
          markMovedFrom: visibleMarkOrigin(finding),
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/findings");
  }
}

type QualityFieldsKey =
  | "qualityStatus"
  | "qualityReasons"
  | "reviewerVerdict"
  | "reviewerReason"
  | "reviewerCitation";

function stripQualityFields<T extends Record<QualityFieldsKey, unknown>>(
  finding: T
): Omit<T, QualityFieldsKey> {
  const {
    qualityStatus: _qs,
    qualityReasons: _qr,
    reviewerVerdict: _rv,
    reviewerReason: _rr,
    reviewerCitation: _rc,
    ...rest
  } = finding;
  return rest;
}
