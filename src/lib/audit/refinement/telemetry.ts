import { Prisma } from "@/generated/prisma";

import type { RefinedFindingState } from "./rules/types";

export function computeCounts(findings: RefinedFindingState[]) {
  return {
    findingsInput: findings.length,
    findingsVisible: findings.filter((finding) => finding.visibleInReport).length,
    findingsHidden: findings.filter((finding) => !finding.visibleInReport).length,
    findingsRedacted: findings.filter((finding) => finding.redactionApplied).length,
    findingsContradicted: findings.filter((finding) => finding.qualityStatus === "CONTRADICTED").length,
    findingsWeakEvidence: findings.filter((finding) => finding.qualityStatus === "WEAK_EVIDENCE").length,
    findingsAbsenceClaim: findings.filter(
      (finding) => finding.sourceMetadata?.pathStatus === "absence_claim"
    ).length,
    findingsDuplicateCrossDomain: findings.filter((finding) => Boolean(finding.duplicateOfId)).length,
  };
}

export function computeHallucinationRate(counts: {
  findingsInput: number;
  findingsContradicted: number;
  findingsWeakEvidence: number;
}) {
  if (counts.findingsInput === 0) return null;
  return new Prisma.Decimal(counts.findingsContradicted + counts.findingsWeakEvidence)
    .dividedBy(counts.findingsInput)
    .toDecimalPlaces(4);
}
