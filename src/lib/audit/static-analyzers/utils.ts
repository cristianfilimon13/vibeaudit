import { FindingSeverity } from "@/generated/prisma";
import { createStaticFindingFingerprint } from "./fingerprint";
import { safeReadText } from "./safe-read";
import {
  STATIC_ANALYZER_MAX_FINDINGS,
  type StaticAnalyzerDefinition,
  type StaticAnalyzerDiagnostic,
  type StaticAnalyzerFinding,
  type StaticAnalyzerResult,
} from "./types";

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getStringRecord(
  object: JsonRecord,
  key: string
): Record<string, string> {
  const value = object[key];
  if (!isRecord(value)) return {};

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}

export async function readJsonObject(
  repoPath: string,
  path: string
): Promise<
  | { ok: true; path: string; content: string; value: JsonRecord }
  | { ok: false; path: string; message: string }
> {
  const text = await safeReadText(repoPath, path);
  if (!text.ok) {
    return { ok: false, path, message: text.message };
  }

  try {
    const value = JSON.parse(text.content);
    if (!isRecord(value)) {
      return { ok: false, path, message: `${path} is not a JSON object` };
    }
    return { ok: true, path, content: text.content, value };
  } catch {
    return { ok: false, path, message: `${path} contains invalid JSON` };
  }
}

export function createAnalyzerFinding(
  input: Omit<StaticAnalyzerFinding, "fingerprint">
): StaticAnalyzerFinding {
  return {
    ...input,
    fingerprint: createStaticFindingFingerprint(input),
  };
}

export function finalizeAnalyzerResult(
  analyzer: StaticAnalyzerDefinition,
  findings: StaticAnalyzerFinding[],
  diagnostics: StaticAnalyzerDiagnostic[] = [],
  summary?: Record<string, unknown>
): StaticAnalyzerResult {
  const cappedFindings = findings.slice(0, STATIC_ANALYZER_MAX_FINDINGS);
  const cappedDiagnostics = [...diagnostics];

  if (findings.length > cappedFindings.length) {
    cappedDiagnostics.push({
      level: "warn",
      message: `${analyzer.id} produced ${findings.length} findings; capped at ${STATIC_ANALYZER_MAX_FINDINGS}.`,
    });
  }

  return {
    analyzerId: analyzer.id,
    analyzerVersion: analyzer.version,
    findings: cappedFindings,
    diagnostics: cappedDiagnostics,
    summary,
    skipped: false,
  };
}

export function lineNumberFor(content: string, needle: string): number | undefined {
  const index = content.indexOf(needle);
  if (index === -1) return undefined;
  return content.slice(0, index).split("\n").length;
}

export function severityFromNpmAudit(value: string | undefined): FindingSeverity {
  switch (value?.toLowerCase()) {
    case "critical":
      return FindingSeverity.CRITICAL;
    case "high":
      return FindingSeverity.HIGH;
    case "moderate":
    case "medium":
      return FindingSeverity.MEDIUM;
    case "low":
      return FindingSeverity.LOW;
    default:
      return FindingSeverity.INFO;
  }
}
