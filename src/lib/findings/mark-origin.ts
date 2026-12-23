import type { FindingStatus, Prisma } from "@/generated/prisma";

export type MarkOrigin = {
  id: string;
  title: string;
  status: "ACCEPTED_RISK" | "FALSE_POSITIVE";
  resultCreatedAt: string;
};

export const MARK_ORIGIN_SELECT = {
  markMovedFrom: {
    select: {
      id: true,
      title: true,
      status: true,
      acceptedRiskId: true,
      auditResult: { select: { createdAt: true } },
    },
  },
} satisfies Prisma.FindingSelect;

export function visibleMarkOrigin(finding: {
  status: FindingStatus;
  acceptedRiskId: string | null;
  markMovedFrom: {
    id: string;
    title: string;
    status: FindingStatus;
    acceptedRiskId: string | null;
    auditResult: { createdAt: Date };
  } | null;
}): MarkOrigin | null {
  const { status, acceptedRiskId, markMovedFrom } = finding;
  if (!markMovedFrom || markMovedFrom.status !== status) return null;
  if (status !== "ACCEPTED_RISK" && status !== "FALSE_POSITIVE") return null;
  if (status === "ACCEPTED_RISK" && markMovedFrom.acceptedRiskId !== acceptedRiskId) return null;

  return {
    id: markMovedFrom.id,
    title: markMovedFrom.title,
    status,
    resultCreatedAt: markMovedFrom.auditResult.createdAt.toISOString(),
  };
}
