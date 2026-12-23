export const severityOrder = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] as const;

export type CleanupEffort = "XS" | "S" | "M" | "L" | "XL";
export type SeverityLevel = (typeof severityOrder)[number];
export type SeverityCount = Record<SeverityLevel, number>;
export type DomainGrade = "A" | "B" | "C" | "D" | "E";

export interface GradeBearingFinding {
  severity: string;
  reviewedSeverity?: string | null;
  visibleInReport?: boolean;
}

export const DOMAIN_EFFORT_MAX = {
  XS: 2,
  S: 8,
  M: 20,
  L: 45,
} as const;

export const OVERALL_EFFORT_MAX = {
  XS: 6,
  S: 25,
  M: 70,
  L: 160,
} as const;

const severityWeights: Record<SeverityLevel, number> = {
  CRITICAL: 8,
  HIGH: 5,
  MEDIUM: 2,
  LOW: 1,
  INFO: 0,
};

const gradeRanks: Record<DomainGrade, number> = {
  A: 0,
  B: 1,
  C: 2,
  D: 3,
  E: 4,
};

export function emptySeverityCount(): SeverityCount {
  return {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
    INFO: 0,
  };
}

export function ceilingGrade(counts: SeverityCount): DomainGrade {
  if (counts.CRITICAL > 0) return "E";
  if (counts.HIGH > 0) return "D";
  if (counts.MEDIUM > 0) return "C";
  if (counts.LOW > 0) return "B";
  return "A";
}

export function worstGrade(grades: Array<string | null>): DomainGrade | null {
  let worst: DomainGrade | null = null;

  for (const grade of grades) {
    const normalized = normalizeGrade(grade);
    if (!normalized) continue;

    if (!worst || gradeRanks[normalized] > gradeRanks[worst]) {
      worst = normalized;
    }
  }

  return worst;
}

export function weightedPoints(counts: SeverityCount): number {
  return severityOrder.reduce((sum, severity) => {
    const count = counts[severity];
    const effectiveCount = Math.min(count, 3) + Math.max(count - 3, 0) * 0.5;
    return sum + effectiveCount * severityWeights[severity];
  }, 0);
}

export function cleanupEffort(
  counts: SeverityCount,
  scale: "domain" | "overall"
): CleanupEffort {
  const points = weightedPoints(counts);
  const ladder = scale === "domain" ? DOMAIN_EFFORT_MAX : OVERALL_EFFORT_MAX;

  if (points <= ladder.XS) return "XS";
  if (points <= ladder.S) return "S";
  if (points <= ladder.M) return "M";
  if (points <= ladder.L) return "L";
  return "XL";
}

export function aggregateCounts(findings: GradeBearingFinding[]): SeverityCount {
  return findings.reduce<SeverityCount>((counts, finding) => {
    if (finding.visibleInReport === false) {
      return counts;
    }

    const severity = normalizeSeverity(finding.reviewedSeverity ?? finding.severity);
    counts[severity] += 1;
    return counts;
  }, emptySeverityCount());
}

export function sumSeverityCounts(counts: readonly SeverityCount[]): SeverityCount {
  const total = emptySeverityCount();
  for (const count of counts) {
    for (const severity of severityOrder) total[severity] += count[severity];
  }
  return total;
}

function normalizeGrade(grade: string | null): DomainGrade | null {
  const first = grade?.trim().charAt(0).toUpperCase();
  if (first && first in gradeRanks) {
    return first as DomainGrade;
  }
  if (first === "F") {
    return "E";
  }
  return null;
}

function normalizeSeverity(severity: string | null | undefined): SeverityLevel {
  const normalized = severity?.trim().toUpperCase();
  if (normalized && severityOrder.includes(normalized as SeverityLevel)) {
    return normalized as SeverityLevel;
  }
  return "INFO";
}
