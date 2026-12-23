/**
 * Exemptions and deviations at run time.
 *
 *   - Element: an `AcceptedRiskElement` whose `AcceptedRisk` is live
 *     (`deletedAt: null`) and unexpired (`expiresAt` null or in the future) →
 *     `exempt: true`, mirrored finding `ACCEPTED_RISK` + `acceptedRiskId`.
 *     Expired → the element FAILs with `exemptionExpired: true`, finding `OPEN`
 *     (consistent with `revertExpiredAcceptedRisks`). A soft-deleted risk
 *     exempts nothing.
 *   - Item: `CHECK_REMOVED` unexpired → SKIPPED; expired → runs, every evidence
 *     entry carries `reconfirm: true`. `NOT_APPLICABLE` → NOT_APPLICABLE
 *     (never expires). An item disabled without a deviation → SKIPPED.
 */
import type { ChecklistDeviationKind } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import type { CheckEvidenceEntry } from "@/lib/checklist/types";

export type ItemDisposition = "run" | "run_reconfirm" | "skipped" | "not_applicable";

export type DeviationRow = {
  itemId: string;
  kind: ChecklistDeviationKind;
  expiresAt: Date | null;
  createdAt: Date;
};

export function itemDisposition(
  item: { id: string; enabled: boolean },
  deviations: DeviationRow[],
  now: Date
): ItemDisposition {
  const own = deviations
    .filter((deviation) => deviation.itemId === item.id)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  if (own.some((deviation) => deviation.kind === "NOT_APPLICABLE")) return "not_applicable";
  const removed = own.find((deviation) => deviation.kind === "CHECK_REMOVED");
  if (removed) {
    const expired = removed.expiresAt !== null && removed.expiresAt.getTime() <= now.getTime();
    return expired ? "run_reconfirm" : "skipped";
  }
  return item.enabled ? "run" : "skipped";
}

export function isRunnable(disposition: ItemDisposition): boolean {
  return disposition === "run" || disposition === "run_reconfirm";
}

export type ElementExemption = { acceptedRiskId: string; expiresAt: Date | null };

/** `checkKey` → `elementKey` → the live accepted risk scoping it. */
export type ExemptionIndex = Map<string, Map<string, ElementExemption>>;

export const EXEMPTIONS_TAKE = 5_000;

export async function loadElementExemptions(projectId: string, checkKeys: string[]): Promise<ExemptionIndex> {
  const index: ExemptionIndex = new Map();
  if (checkKeys.length === 0) return index;
  const rows = await prisma.acceptedRiskElement.findMany({
    where: { projectId, checkKey: { in: checkKeys }, acceptedRisk: { deletedAt: null } },
    select: {
      checkKey: true,
      elementKey: true,
      acceptedRisk: { select: { id: true, expiresAt: true } },
    },
    take: EXEMPTIONS_TAKE,
  });
  for (const row of rows) {
    let byElement = index.get(row.checkKey);
    if (!byElement) {
      byElement = new Map();
      index.set(row.checkKey, byElement);
    }
    byElement.set(row.elementKey, { acceptedRiskId: row.acceptedRisk.id, expiresAt: row.acceptedRisk.expiresAt });
  }
  return index;
}

/**
 * Applies the element exemptions (and the item's `reconfirm` flag) to the
 * evidence entries of one check. Only FAIL entries can be exempt.
 */
export function applyExemptions(
  entries: CheckEvidenceEntry[],
  exemptions: Map<string, ElementExemption> | undefined,
  options: { now: Date; reconfirm: boolean }
): CheckEvidenceEntry[] {
  return entries.map((entry) => {
    const next: CheckEvidenceEntry = { ...entry, exempt: false };
    if (options.reconfirm) next.reconfirm = true;
    if (entry.verdict !== "FAIL") return next;
    const exemption = exemptions?.get(entry.elementKey);
    if (!exemption) return next;
    const active = exemption.expiresAt === null || exemption.expiresAt.getTime() > options.now.getTime();
    if (active) {
      next.exempt = true;
      next.acceptedRiskId = exemption.acceptedRiskId;
    } else {
      next.exemptionExpired = true;
    }
    return next;
  });
}
