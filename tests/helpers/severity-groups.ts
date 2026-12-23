interface CountedFinding {
  auditResultId?: unknown;
  severity?: unknown;
  reviewedSeverity?: unknown;
}

/**
 * The rows that `finding.groupBy` returns for these findings when it groups by
 * result, severity and reviewed severity. A test passes only the rows that the
 * query matches: this helper does not filter.
 */
export function severityGroups(findings: readonly CountedFinding[]) {
  const groups = new Map<string, CountedFinding & { _count: { _all: number } }>();
  for (const { auditResultId, severity, reviewedSeverity = null } of findings) {
    const key = [auditResultId, severity, reviewedSeverity].join("|");
    const group = groups.get(key) ?? {
      auditResultId, severity, reviewedSeverity, _count: { _all: 0 },
    };
    group._count._all += 1;
    groups.set(key, group);
  }
  return [...groups.values()];
}
