import type { AuditDomain } from "@/generated/prisma";
import {
  STATIC_ANALYZER_EVIDENCE_MAX_CHARS,
  type StaticAnalyzerFinding,
  type StaticAnalyzerReport,
} from "./types";

export function findingsForDomain(
  report: StaticAnalyzerReport | null | undefined,
  domain: AuditDomain
): StaticAnalyzerFinding[] {
  if (!report) return [];
  return report.findings.filter((finding) => finding.domain === domain);
}

export function renderStaticAnalyzerEvidence(
  report: StaticAnalyzerReport | null | undefined,
  domain: AuditDomain,
  options?: { maxChars?: number }
): string {
  const findings = findingsForDomain(report, domain);
  if (findings.length === 0) return "";

  const maxChars = options?.maxChars ?? STATIC_ANALYZER_EVIDENCE_MAX_CHARS;
  const lines = [
    "## Static Analyzer Evidence",
    "The following deterministic findings are generated separately and will be stored as static findings.",
    "Use them for grade/context, but avoid duplicating exact static findings in the LLM findings list.",
    "",
  ];

  for (const finding of findings) {
    lines.push(
      `- [${finding.severity}] ${finding.title} (${finding.analyzerId}/${finding.ruleId})`
    );
    if (finding.filePath) {
      lines.push(`  File: ${finding.filePath}${finding.lineNumber ? `:${finding.lineNumber}` : ""}`);
    }
    if (finding.evidence.length > 0) {
      lines.push(`  Evidence: ${finding.evidence.slice(0, 3).join("; ")}`);
    }
    if (finding.suggestion) {
      lines.push(`  Suggested fix: ${finding.suggestion}`);
    }
  }

  const rendered = lines.join("\n");
  if (rendered.length <= maxChars) return rendered;
  const suffix = "\n\n[Static analyzer evidence truncated]";
  if (maxChars <= suffix.length) {
    return suffix.slice(0, maxChars);
  }
  return `${rendered.slice(0, maxChars - suffix.length)}${suffix}`;
}
