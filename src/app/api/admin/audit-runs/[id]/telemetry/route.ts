import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import {
  forbidden,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";

type RouteContext = { params: Promise<{ id: string }> };

interface StoredToolCall {
  toolName?: string;
  latencyMs?: number;
  success?: boolean;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    const { id } = await context.params;
    const run = await prisma.auditRun.findUnique({
      where: { id },
      select: {
        id: true,
        results: {
          where: { deletedAt: null }, // Live results only (no duplicate telemetry rows)
          select: {
            id: true,
            grade: true,
            durationMs: true,
            toolCallsJson: true,
            turnCount: true,
            cacheReadInputTokens: true,
            cacheCreationInputTokens: true,
            auditPrompt: { select: { domain: true, name: true } },
            apiUsage: {
              select: { costUsd: true, inputTokens: true, outputTokens: true },
            },
          },
          orderBy: { auditPrompt: { domain: "asc" } },
          take: 100,
        },
        staticAnalyzerRuns: {
          select: {
            id: true,
            analyzerId: true,
            analyzerVersion: true,
            status: true,
            durationMs: true,
            findingsCreated: true,
            errorMessage: true,
            summary: true,
            createdAt: true,
            findings: {
              where: { deletedAt: null }, // Exclude soft-deleted findings
              select: {
                auditResult: {
                  select: {
                    auditPrompt: {
                      select: { domain: true },
                    },
                  },
                },
              },
              take: 1000,
            },
          },
          orderBy: { createdAt: "asc" },
          take: 100,
        },
      },
    });

    if (!run) return notFound("Audit run");

    const graphIndexRun = await prisma.graphIndexRun.findFirst({
      where: { auditRunId: id },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        status: true,
        triggeredBy: true,
        indexedSha: true,
        durationMs: true,
        nodeCount: true,
        edgeCount: true,
        whyNoteCount: true,
        coChangePairsCount: true,
        filesIndexedCount: true,
        filesSkippedCount: true,
        errorMessage: true,
        queryGraphCallsJson: true,
        summary: true,
        createdAt: true,
        completedAt: true,
      },
    });

    log.apiCall("VibeAudit", "audit run telemetry", { auditRunId: id });

    const domains = run.results.map((result) => {
      const toolCalls = normalizeToolCalls(result.toolCallsJson);
      const cacheReadInputTokens = result.cacheReadInputTokens ?? 0;
      const cacheCreationInputTokens = result.cacheCreationInputTokens ?? 0;
      const uncachedInputTokens = result.apiUsage.reduce(
        (sum, usage) => sum + usage.inputTokens,
        0
      );
      const cacheDenominator =
        uncachedInputTokens + cacheReadInputTokens + cacheCreationInputTokens;

      return {
        auditResultId: result.id,
        domain: result.auditPrompt.domain,
        name: result.auditPrompt.name,
        grade: result.grade,
        durationMs: result.durationMs,
        turnCount: result.turnCount ?? 0,
        cacheReadInputTokens,
        cacheCreationInputTokens,
        cacheHitRate:
          cacheDenominator > 0 ? cacheReadInputTokens / cacheDenominator : 0,
        costUsd: result.apiUsage
          .reduce((sum, usage) => sum + Number(usage.costUsd), 0)
          .toFixed(6),
        toolCalls,
      };
    });

    const allToolCalls = domains.flatMap((domain) => domain.toolCalls);
    const byTool = allToolCalls.reduce<
      Record<string, { count: number; errors: number; avgLatencyMs: number; totalLatencyMs: number }>
    >((acc, call) => {
      const toolName = call.toolName ?? "unknown";
      const stats = acc[toolName] ?? {
        count: 0,
        errors: 0,
        avgLatencyMs: 0,
        totalLatencyMs: 0,
      };
      stats.count += 1;
      stats.errors += call.success === false ? 1 : 0;
      stats.totalLatencyMs += call.latencyMs ?? 0;
      stats.avgLatencyMs = Math.round(stats.totalLatencyMs / stats.count);
      acc[toolName] = stats;
      return acc;
    }, {});
    const staticAnalyzers = run.staticAnalyzerRuns.map((analyzerRun) => ({
      id: analyzerRun.id,
      analyzerId: analyzerRun.analyzerId,
      analyzerVersion: analyzerRun.analyzerVersion,
      status: analyzerRun.status,
      durationMs: analyzerRun.durationMs,
      findingsCreated: analyzerRun.findingsCreated,
      errorMessage: analyzerRun.errorMessage,
      summary: analyzerRun.summary,
      createdAt: analyzerRun.createdAt,
    }));
    const analyzerFindingsByDomain = run.staticAnalyzerRuns.reduce<
      Record<string, number>
    >((acc, analyzerRun) => {
      for (const finding of analyzerRun.findings) {
        const domain = finding.auditResult.auditPrompt.domain;
        acc[domain] = (acc[domain] ?? 0) + 1;
      }
      return acc;
    }, {});

    return success({
      runId: run.id,
      turnCount: domains.reduce((sum, domain) => sum + domain.turnCount, 0),
      cacheReadInputTokens: domains.reduce(
        (sum, domain) => sum + domain.cacheReadInputTokens,
        0
      ),
      cacheCreationInputTokens: domains.reduce(
        (sum, domain) => sum + domain.cacheCreationInputTokens,
        0
      ),
      cacheHitRate:
        domains.length > 0
          ? domains.reduce((sum, domain) => sum + domain.cacheHitRate, 0) /
            domains.length
          : 0,
      totalCostUsd: domains
        .reduce((sum, domain) => sum + Number(domain.costUsd), 0)
        .toFixed(6),
      byTool,
      staticAnalyzerSummary: {
        totalRuns: staticAnalyzers.length,
        completed: staticAnalyzers.filter((run) => run.status === "COMPLETED").length,
        failed: staticAnalyzers.filter((run) => run.status === "FAILED").length,
        skipped: staticAnalyzers.filter((run) => run.status === "SKIPPED").length,
        findingsCreated: staticAnalyzers.reduce(
          (sum, run) => sum + run.findingsCreated,
          0
        ),
      },
      analyzers: staticAnalyzers,
      analyzerFindingsByDomain,
      staticAnalyzers,
      domains,
      toolCalls: allToolCalls.slice(0, 100),
      graph: graphIndexRun
        ? {
            indexRunId: graphIndexRun.id,
            status: graphIndexRun.status,
            triggeredBy: graphIndexRun.triggeredBy,
            indexedSha: graphIndexRun.indexedSha,
            durationMs: graphIndexRun.durationMs,
            nodeCount: graphIndexRun.nodeCount,
            edgeCount: graphIndexRun.edgeCount,
            whyNoteCount: graphIndexRun.whyNoteCount,
            coChangePairsCount: graphIndexRun.coChangePairsCount,
            filesIndexedCount: graphIndexRun.filesIndexedCount,
            filesSkippedCount: graphIndexRun.filesSkippedCount,
            errorMessage: graphIndexRun.errorMessage,
            summary: graphIndexRun.summary,
            queryGraphCalls: Array.isArray(graphIndexRun.queryGraphCallsJson)
              ? graphIndexRun.queryGraphCallsJson.slice(0, 100)
              : [],
            createdAt: graphIndexRun.createdAt,
            completedAt: graphIndexRun.completedAt,
          }
        : null,
    });
  } catch (error) {
    return serverError(error, "GET /api/admin/audit-runs/[id]/telemetry");
  }
}

function normalizeToolCalls(value: unknown): StoredToolCall[] {
  if (Array.isArray(value)) return value as StoredToolCall[];
  if (value && typeof value === "object") {
    const stored = value as { first?: unknown; last?: unknown };
    return [
      ...(Array.isArray(stored.first) ? (stored.first as StoredToolCall[]) : []),
      ...(Array.isArray(stored.last) ? (stored.last as StoredToolCall[]) : []),
    ];
  }
  return [];
}
