import { createHash } from "node:crypto";

import type { AuditDomain } from "@/generated/prisma";
import type { QualityRule } from "../types";

const DOMAIN_PRIORITY: AuditDomain[] = [
  "SECURITY",
  "BUSINESS_RULES",
  "ARCHITECTURE",
  "PERFORMANCE",
  "TESTING",
  "DEPENDENCIES",
  "DEVOPS",
  "CODE_QUALITY",
  "API_DOCUMENTATION",
  "ACCESSIBILITY",
  "ERROR_HANDLING",
  "DATA_MANAGEMENT",
  "SCALABILITY",
  "INTEGRATIONS",
  "LOGGING",
  "SYSTEM_GUIDE",
];

const SEVERITY_RANK = { CRITICAL: 5, HIGH: 4, MEDIUM: 3, LOW: 2, INFO: 1 };

export const crossDomainFingerprintRule: QualityRule = {
  id: "dedupe.cross_domain_fingerprint",
  version: "1.0.0",
  phase: "dedupe",
  async run(ctx) {
    let touched = 0;
    const groups = new Map<string, typeof ctx.findings>();

    for (const finding of ctx.findings) {
      if (!finding.filePath || !finding.lineNumber) continue;
      const key = `${finding.filePath}:${finding.lineNumber}:${normalizeTitle(finding.title)}`;
      const hash = createHash("sha256").update(key).digest("hex");
      finding.duplicateGroupKey = hash;
      groups.set(hash, [...(groups.get(hash) ?? []), finding]);
    }

    for (const [hash, group] of groups.entries()) {
      if (group.length < 2) continue;
      const primary = [...group].sort(compareFindings)[0]!;
      for (const finding of group) {
        finding.duplicateGroupKey = hash;
        if (finding.id === primary.id) continue;
        finding.duplicateOfId = primary.id;
        finding.visibleInReport = false;
        finding.qualityStatus = "DUPLICATE";
        finding.qualityReasons = [
          ...new Set([...finding.qualityReasons, "dedupe.cross_domain_fingerprint"]),
        ];
        touched += 1;
      }
      ctx.telemetry.findingsDuplicateCrossDomain += group.length - 1;
    }

    return {
      ruleId: "dedupe.cross_domain_fingerprint",
      phase: "dedupe",
      findingsTouched: touched,
    };
  },
};

function normalizeTitle(title: string) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function compareFindings(
  a: { severity: keyof typeof SEVERITY_RANK; description: string; domain?: AuditDomain },
  b: { severity: keyof typeof SEVERITY_RANK; description: string; domain?: AuditDomain }
) {
  const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (bySeverity !== 0) return bySeverity;

  const byDescription = b.description.length - a.description.length;
  if (byDescription !== 0) return byDescription;

  return DOMAIN_PRIORITY.indexOf(a.domain ?? "SYSTEM_GUIDE") - DOMAIN_PRIORITY.indexOf(b.domain ?? "SYSTEM_GUIDE");
}
