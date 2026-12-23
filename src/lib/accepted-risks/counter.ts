import { Prisma } from "@/generated/prisma";

/**
 * Allocate the next per-project `arSeq` for an AcceptedRisk, inside the caller's
 * transaction. A plain `count(*)+1` would count soft-deleted rows and collide
 * under concurrency.
 *
 * The atomic `UPDATE … RETURNING` takes a row lock on the project's counter, so
 * concurrent allocations serialize and every caller gets a distinct, monotonic
 * value. `arSeq` is never reused — soft-deleting an AcceptedRisk leaves a gap on
 * purpose (contiguity is not an invariant).
 *
 * Must run inside a `$transaction` so the allocation and the AcceptedRisk create
 * commit (or roll back) together.
 *
 * @param projectId  Project the AcceptedRisk belongs to.
 * @param tx         Interactive transaction client.
 * @returns The allocated `arSeq` (>= 1). Format the label via `AR-${pad(seq)}`.
 */
export async function allocateArSeq(
  projectId: string,
  tx: Prisma.TransactionClient
): Promise<number> {
  const updated = await tx.$queryRaw<{ arSeq: number }[]>`
    UPDATE "project_ar_counters"
    SET "nextArSeq" = "nextArSeq" + 1
    WHERE "projectId" = ${projectId}
    RETURNING "nextArSeq" - 1 AS "arSeq"
  `;
  if (updated.length > 0) return updated[0].arSeq;

  // Defensive: no counter row yet. The migration backfilled a counter for
  // every then-existing project, so this path only fires for projects created
  // after that migration whose counter row is somehow missing. Create one
  // atomically; ON CONFLICT covers a concurrent insert by falling back to the
  // increment path so two racers still get distinct values.
  const inserted = await tx.$queryRaw<{ arSeq: number }[]>`
    INSERT INTO "project_ar_counters" ("projectId", "nextArSeq")
    VALUES (${projectId}, 2)
    ON CONFLICT ("projectId")
      DO UPDATE SET "nextArSeq" = "project_ar_counters"."nextArSeq" + 1
    RETURNING "nextArSeq" - 1 AS "arSeq"
  `;
  return inserted[0].arSeq;
}
