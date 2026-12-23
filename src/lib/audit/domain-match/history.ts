import type { Prisma } from "@/generated/prisma";

export const DOMAIN_HISTORY_LIMIT = 20;

export function domainHistoryWhere(live: {
  auditRunId: string;
  auditPromptId: string;
}): Prisma.AuditResultWhereInput {
  return {
    auditRunId: live.auditRunId,
    auditPromptId: live.auditPromptId,
    deletedAt: { not: null },
    OR: [{ gradeRefined: { not: null } }, { grade: { not: null } }],
  };
}

export function visibleFindingsOfResultWhere(result: {
  id: string;
  deletedAt: Date | null;
}): Prisma.FindingWhereInput {
  return { auditResultId: result.id, visibleInReport: true, deletedAt: result.deletedAt ?? null };
}

export function isGradedResult(r: { grade: string | null; gradeRefined: string | null }): boolean {
  return (r.gradeRefined ?? r.grade) !== null;
}

export function isMatchableResult(r: {
  grade: string | null;
  gradeRefined: string | null;
  findingsCompleteAt: Date | null;
}): boolean {
  return isGradedResult(r) && r.findingsCompleteAt !== null;
}
