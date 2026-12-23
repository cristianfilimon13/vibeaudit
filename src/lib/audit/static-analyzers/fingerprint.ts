import { createHash } from "crypto";
import type { StaticAnalyzerFinding } from "./types";

export function createStaticFindingFingerprint(
  input: Omit<StaticAnalyzerFinding, "fingerprint">
): string {
  const payload = [
    input.analyzerId,
    input.analyzerVersion,
    input.ruleId,
    input.domain,
    input.filePath ?? "",
    input.lineNumber ?? "",
    normalize(input.title),
    ...input.evidence.map(normalize),
  ].join("\u001f");

  return createHash("sha256").update(payload).digest("hex");
}

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}
