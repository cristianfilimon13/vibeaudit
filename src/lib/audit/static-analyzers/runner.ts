import {
  Prisma,
  StaticAnalyzerRunStatus,
  type AuditDomain,
} from "@/generated/prisma";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { publicFailureText, type PublicFailureText } from "../failure-text";
import { redactJsonDeep } from "../redact-json";
import { staticAnalyzerDefinitions } from "./registry";
import type {
  StaticAnalyzerContext,
  StaticAnalyzerDefinition,
  StaticAnalyzerDiagnostic,
  StaticAnalyzerFinding,
  StaticAnalyzerReport,
  StaticAnalyzerResult,
} from "./types";

export function staticAnalyzersEnabled(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >
): boolean {
  return (
    (env.AUDIT_STATIC_ANALYZERS_ENABLED ?? env.STATIC_ANALYZERS_ENABLED) !==
    "false"
  );
}

export async function runStaticAnalyzers(
  context: StaticAnalyzerContext,
  options?: {
    analyzers?: StaticAnalyzerDefinition[];
    writeTelemetry?: boolean;
  }
): Promise<StaticAnalyzerReport> {
  const analyzers = options?.analyzers ?? staticAnalyzerDefinitions;
  if (!staticAnalyzersEnabled()) {
    return {
      findings: [],
      diagnostics: [
        {
          level: "info",
          message:
            "Static analyzers skipped because AUDIT_STATIC_ANALYZERS_ENABLED=false.",
        },
      ],
      results: [],
    };
  }

  const results: StaticAnalyzerResult[] = [];
  const findings: StaticAnalyzerFinding[] = [];
  const diagnostics: StaticAnalyzerDiagnostic[] = [];
  const writeTelemetry = options?.writeTelemetry !== false && !!context.auditRunId;

  for (const analyzer of analyzers) {
    const startedAt = Date.now();
    try {
      const result = await analyzer.analyze(context);
      const durationMs = Date.now() - startedAt;
      // The report can also be cached for a resumed run.
      const summary = result.summary
        ? (redactJsonDeep(toJsonSafe(result.summary)).value as Prisma.InputJsonObject)
        : undefined;
      const analyzerRunId = writeTelemetry
        ? await createAnalyzerRun({
            auditRunId: context.auditRunId!,
            analyzer,
            status: result.skipped
              ? StaticAnalyzerRunStatus.SKIPPED
              : StaticAnalyzerRunStatus.COMPLETED,
            durationMs,
            findingsCreated: result.findings.length,
            summary,
          })
        : undefined;
      const resultWithRun = { ...result, summary, analyzerRunId };

      results.push(resultWithRun);
      findings.push(...result.findings);
      diagnostics.push(...result.diagnostics);
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = publicFailureText(error, {
        phase: "static_analysis",
        runId: context.auditRunId,
        projectId: context.projectId,
      });
      const diagnostic: StaticAnalyzerDiagnostic = {
        level: "error",
        message: `${analyzer.id} failed: ${message}`,
      };

      log.error("[StaticAnalyzers] Analyzer failed", {
        analyzerId: analyzer.id,
        auditRunId: context.auditRunId,
        error: message,
      });

      const analyzerRunId = writeTelemetry
        ? await createAnalyzerRun({
            auditRunId: context.auditRunId!,
            analyzer,
            status: StaticAnalyzerRunStatus.FAILED,
            durationMs,
            findingsCreated: 0,
            errorMessage: message,
          })
        : undefined;

      results.push({
        analyzerId: analyzer.id,
        analyzerVersion: analyzer.version,
        analyzerRunId,
        findings: [],
        diagnostics: [diagnostic],
        skipped: false,
      });
      diagnostics.push(diagnostic);
    }
  }

  log.info("[StaticAnalyzers] Completed analyzers", {
    auditRunId: context.auditRunId,
    analyzerCount: analyzers.length,
    findingCount: findings.length,
  });

  return { findings, diagnostics, results };
}

export function staticFindingCountsByDomain(
  report: StaticAnalyzerReport | null | undefined
): Partial<Record<AuditDomain, number>> {
  const counts: Partial<Record<AuditDomain, number>> = {};
  for (const finding of report?.findings ?? []) {
    counts[finding.domain] = (counts[finding.domain] ?? 0) + 1;
  }
  return counts;
}

async function createAnalyzerRun(input: {
  auditRunId: string;
  analyzer: StaticAnalyzerDefinition;
  status: StaticAnalyzerRunStatus;
  durationMs: number;
  findingsCreated: number;
  errorMessage?: PublicFailureText;
  summary?: Prisma.InputJsonObject;
}): Promise<string> {
  const created = await prisma.staticAnalyzerRun.create({
    data: {
      auditRunId: input.auditRunId,
      analyzerId: input.analyzer.id,
      analyzerVersion: input.analyzer.version,
      status: input.status,
      durationMs: input.durationMs,
      findingsCreated: input.findingsCreated,
      errorMessage: input.errorMessage,
      summary: input.summary,
    },
    select: { id: true },
  });
  return created.id;
}

function toJsonSafe(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value));
}
