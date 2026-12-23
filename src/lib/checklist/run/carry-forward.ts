/**
 * "Cannot evaluate" never raises the grade.
 *
 * When a check is CANNOT_EVALUATE now and the last COMPLETED run of the project
 * on the same branch that had a checklist run FAILED the same `checkKey`, the
 * elements that failed then are mirrored again (`carriedFromCannotEvaluate: true`,
 * `carriedFailFromRunId`). The lookup is per project and branch, never through
 * `previousRunId`: it must not depend on the comparative mode.
 */
import { runsOnBranchWhere, type BaselineProject } from "@/lib/audit/run-baseline";
import { prisma } from "@/lib/prisma";
import type { CheckEvidenceEntry } from "@/lib/checklist/types";

export type PreviousFail = { auditRunId: string; elements: CheckEvidenceEntry[] };

/** `checkKey` → the previous run's FAIL on it. Absent = nothing to carry. */
export type PreviousFailIndex = Map<string, PreviousFail>;

export const PREVIOUS_RESULTS_TAKE = 1_000;

export async function loadPreviousFails(input: {
  project: BaselineProject;
  auditRunId: string;
  /** The branch this run reads. */
  branch: string;
}): Promise<PreviousFailIndex> {
  const index: PreviousFailIndex = new Map();
  const previous = await prisma.auditRun.findFirst({
    where: {
      projectId: input.project.id,
      id: { not: input.auditRunId },
      status: "COMPLETED",
      deletedAt: null,
      checklistRun: { isNot: null },
      ...(await runsOnBranchWhere(input.project, input.branch)),
    },
    orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true, checklistRun: { select: { id: true } } },
  });
  if (!previous?.checklistRun) return index;

  const results = await prisma.checkResult.findMany({
    where: { checklistRunId: previous.checklistRun.id, status: "FAIL" },
    select: { evidence: true, item: { select: { checkKey: true } } },
    take: PREVIOUS_RESULTS_TAKE,
  });
  for (const result of results) {
    const elements = readEvidence(result.evidence).filter((entry) => entry.verdict === "FAIL");
    if (elements.length === 0) continue;
    index.set(result.item.checkKey, { auditRunId: previous.id, elements });
  }
  return index;
}

/**
 * The entries to mirror again for a CANNOT_EVALUATE check, or null when the
 * previous run did not fail it. Exemption flags are recomputed by the caller.
 */
export function carryForward(
  checkKey: string,
  status: "PASS" | "FAIL" | "CANNOT_EVALUATE",
  previous: PreviousFailIndex
): PreviousFail | null {
  if (status !== "CANNOT_EVALUATE") return null;
  const fail = previous.get(checkKey);
  if (!fail) return null;
  return {
    auditRunId: fail.auditRunId,
    elements: fail.elements.map((entry) => ({
      elementKey: entry.elementKey,
      filePath: entry.filePath,
      lineNumber: entry.lineNumber,
      snippet: entry.snippet,
      verdict: "FAIL",
      exempt: false,
      ...(entry.judgeReason ? { judgeReason: entry.judgeReason } : {}),
      ...(entry.judgeCitation ? { judgeCitation: entry.judgeCitation } : {}),
    })),
  };
}

/** Narrows a stored `CheckResult.evidence` Json to its entries; drops malformed rows. */
export function readEvidence(value: unknown): CheckEvidenceEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is CheckEvidenceEntry =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as CheckEvidenceEntry).elementKey === "string" &&
      typeof (entry as CheckEvidenceEntry).filePath === "string" &&
      typeof (entry as CheckEvidenceEntry).lineNumber === "number" &&
      typeof (entry as CheckEvidenceEntry).verdict === "string"
  );
}
