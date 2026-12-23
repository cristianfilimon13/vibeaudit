import type { AuditDomain, FindingSeverity } from "@/generated/prisma";

export const STATIC_ANALYZER_EVIDENCE_MAX_CHARS = 8_000;
export const STATIC_ANALYZER_MAX_FINDINGS = 50;
export const SAFE_READ_MAX_BYTES = 2 * 1024 * 1024;

export type StaticAnalyzerConfidence = "high" | "medium" | "low";
export type StaticAnalyzerDiagnosticLevel = "info" | "warn" | "error";

export interface StaticAnalyzerContext {
  repoPath: string;
  auditRunId?: string;
  projectId?: string;
  branch?: string | null;
}

export interface StaticAnalyzerDiagnostic {
  level: StaticAnalyzerDiagnosticLevel;
  message: string;
  filePath?: string;
}

export interface StaticAnalyzerFinding {
  domain: AuditDomain;
  severity: FindingSeverity;
  category: string;
  title: string;
  description: string;
  filePath?: string;
  lineNumber?: number;
  codeSnippet?: string;
  suggestion?: string;
  analyzerId: string;
  analyzerVersion: string;
  ruleId: string;
  confidence: StaticAnalyzerConfidence;
  evidence: string[];
  fingerprint: string;
  raw?: unknown;
}

export interface StaticAnalyzerResult {
  analyzerId: string;
  analyzerVersion: string;
  analyzerRunId?: string;
  findings: StaticAnalyzerFinding[];
  diagnostics: StaticAnalyzerDiagnostic[];
  summary?: Record<string, unknown>;
  skipped?: boolean;
}

export interface StaticAnalyzerDefinition {
  id: string;
  version: string;
  name: string;
  domains: AuditDomain[];
  analyze(context: StaticAnalyzerContext): Promise<StaticAnalyzerResult>;
}

export interface StaticAnalyzerReport {
  findings: StaticAnalyzerFinding[];
  diagnostics: StaticAnalyzerDiagnostic[];
  results: StaticAnalyzerResult[];
}

export function emptyAnalyzerResult(
  analyzer: Pick<StaticAnalyzerDefinition, "id" | "version">,
  diagnostics: StaticAnalyzerDiagnostic[] = []
): StaticAnalyzerResult {
  return {
    analyzerId: analyzer.id,
    analyzerVersion: analyzer.version,
    findings: [],
    diagnostics,
    skipped: diagnostics.some((diagnostic) => diagnostic.level === "info"),
  };
}
