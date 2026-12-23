import type { Prisma } from "@/generated/prisma";
import { log } from "@/lib/logger";
import type { DomainMatchPair } from "./types";

const placeSelect = { id: true, filePath: true, category: true, sourceMetadata: true } satisfies Prisma.FindingSelect;
const sourceSelect = {
  ...placeSelect,
  status: true,
  acceptedRiskId: true,
  acceptedRisk: { select: { deletedAt: true, expiresAt: true } },
} satisfies Prisma.FindingSelect;

type MarkPlace = { filePath: string | null; category: string; sourceMetadata: unknown };
type MarkSource = Prisma.FindingGetPayload<{ select: typeof sourceSelect }>;

function rawPathClaim({ sourceMetadata }: MarkPlace) {
  return sourceMetadata && typeof sourceMetadata === "object" && "rawPathClaim" in sourceMetadata
    ? sourceMetadata.rawPathClaim : undefined;
}

// The pair is model output over repository text, so it cannot move a mark on its own.
// The stored file must agree, or the category when neither finding has a file.
export function isSamePlace(older: MarkPlace, newer: MarkPlace): boolean {
  // An omitted sensitive path is not evidence of a fileless finding.
  for (const { sourceMetadata } of [older, newer]) {
    if (sourceMetadata && typeof sourceMetadata === "object" &&
        "pathRedacted" in sourceMetadata && sourceMetadata.pathRedacted === true) return false;
  }
  // Refinement can clear a path containing spaces while retaining its claim.
  if (older.filePath === null && newer.filePath === null) {
    return older.category === newer.category && rawPathClaim(older) === rawPathClaim(newer);
  }
  return older.filePath === newer.filePath;
}

export async function moveTriageMarks(
  tx: Prisma.TransactionClient,
  args: { newerResultId: string; pairs: DomainMatchPair[]; now: Date },
): Promise<number> {
  const { newerResultId, pairs, now } = args;
  if (pairs.length === 0) return 0;

  const destinations = new Map(pairs.map(({ olderFindingId, newerFindingId }) => [olderFindingId, newerFindingId]));
  const sources = await tx.finding.findMany({
    where: { id: { in: [...destinations.keys()] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: sourceSelect,
  });
  // Do not transfer from a partial group if a source disappeared.
  if (sources.length !== destinations.size) return 0;

  const groups = new Map<string, MarkSource[]>();
  for (const source of sources) {
    const targetId = destinations.get(source.id);
    if (!targetId) continue;
    const group = groups.get(targetId);
    if (group) group.push(source);
    else groups.set(targetId, [source]);
  }

  const openTarget = { auditResultId: newerResultId, status: "OPEN", deletedAt: null } satisfies Prisma.FindingWhereInput;
  const targets = await tx.finding.findMany({
    where: { id: { in: [...groups.keys()] }, ...openTarget },
    select: placeSelect,
  });

  let moved = 0;
  for (const target of targets) {
    const group = groups.get(target.id);
    if (!group) continue;
    const [{ status, acceptedRisk, acceptedRiskId }] = group;
    if (status !== "FALSE_POSITIVE" && status !== "ACCEPTED_RISK") continue;
    if (!group.every((source) => source.status === status)) continue;
    if (status === "ACCEPTED_RISK" && (
      !acceptedRiskId ||
      !acceptedRisk ||
      acceptedRisk.deletedAt !== null ||
      (acceptedRisk.expiresAt !== null && acceptedRisk.expiresAt <= now) ||
      !group.every((source) => source.acceptedRiskId === acceptedRiskId)
    )) continue;

    for (const source of group) {
      if (isSamePlace(source, target)) continue;
      log.info("Triage mark move refused: the paired findings differ in file or category", {
        newerResultId, olderFindingId: source.id, newerFindingId: target.id,
      });
    }
    const origin = group.find((source) => isSamePlace(source, target));
    if (!origin) continue;

    const result = await tx.finding.updateMany({
      where: { id: target.id, ...openTarget },
      data: {
        status,
        acceptedRiskId: status === "ACCEPTED_RISK" ? acceptedRiskId : null,
        markMovedFromId: origin.id,
      },
    });
    moved += result.count;
  }
  return moved;
}
