// "falsePositive": the user said the finding is not a real issue. It leaves the
// grade (`isGradeBearing`), so it leaves the Active tier too: the Active rows
// are exactly the rows the severity mix and the filter chips count.
export type FindingTier = "active" | "accepted" | "falsePositive" | "resolved";

export interface FindingTierInput {
  status?: string | null;
  lineageStatus?: string | null;
}

export interface FindingTierGroups<T> {
  active: T[];
  accepted: T[];
  falsePositive: T[];
  resolved: T[];
}

export function tierOf(finding: FindingTierInput): FindingTier {
  if (finding.lineageStatus === "RESOLVED") {
    return "resolved";
  }

  if (finding.status === "FIXED") {
    return "resolved";
  }

  if (finding.status === "ACCEPTED_RISK") {
    return "accepted";
  }

  if (finding.status === "FALSE_POSITIVE") {
    return "falsePositive";
  }

  return "active";
}

export function resolvedFixedTag(
  finding: FindingTierInput
): "Resolved" | "Fixed" | null {
  if (finding.lineageStatus === "RESOLVED") {
    return "Resolved";
  }

  if (finding.status === "FIXED") {
    return "Fixed";
  }

  return null;
}

export function isNewFinding(finding: FindingTierInput): boolean {
  return finding.lineageStatus === "NEW";
}

export function groupIntoTiers<T extends FindingTierInput>(
  findings: T[]
): FindingTierGroups<T> {
  const groups: FindingTierGroups<T> = {
    active: [],
    accepted: [],
    falsePositive: [],
    resolved: [],
  };

  for (const finding of findings) {
    groups[tierOf(finding)].push(finding);
  }

  return groups;
}
