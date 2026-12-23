import { Prisma } from "@/generated/prisma";

/**
 * Allocate the next per-project `runNumber` for an AuditRun. Reuses the
 * per-project counter table (`project_ar_counters`) rather than standing up a
 * second per-project sequence.
 *
 * The atomic `UPDATE … RETURNING` takes a row lock on the project's counter, so
 * concurrent run creates serialize and every caller gets a distinct, monotonic
 * value. `runNumber` is never reused — a failed or soft-deleted run leaves a gap
 * on purpose (contiguity is not an invariant; same posture as `arId`).
 *
 * Because the allocation is a single self-committing statement, it does NOT need to
 * share a transaction with the AuditRun create: the auto-start path passes its `tx`
 * (allocation + create commit together), while the runs route and runner pass the
 * plain `prisma` client (a create that then loses the single-active-run race simply
 * leaves a gap — acceptable by design, same as `arId`).
 *
 * @param projectId  Project the AuditRun belongs to.
 * @param tx         Transaction client OR the base `prisma` client.
 * @returns The allocated `runNumber` (>= 1).
 */
export async function allocateRunNumber(
  projectId: string,
  tx: Prisma.TransactionClient
): Promise<number> {
  const updated = await tx.$queryRaw<{ runNumber: number }[]>`
    UPDATE "project_ar_counters"
    SET "nextRunNumber" = "nextRunNumber" + 1
    WHERE "projectId" = ${projectId}
    RETURNING "nextRunNumber" - 1 AS "runNumber"
  `;
  if (updated.length > 0) return updated[0].runNumber;

  // Defensive: no counter row yet (project predates the counter backfill). Create one
  // atomically; ON CONFLICT covers a concurrent insert by falling back to the
  // increment path so two racers still get distinct values. nextArSeq defaults to 1
  // (no accepted risks allocated yet); only nextRunNumber advances here.
  const inserted = await tx.$queryRaw<{ runNumber: number }[]>`
    INSERT INTO "project_ar_counters" ("projectId", "nextArSeq", "nextRunNumber")
    VALUES (${projectId}, 1, 2)
    ON CONFLICT ("projectId")
      DO UPDATE SET "nextRunNumber" = "project_ar_counters"."nextRunNumber" + 1
    RETURNING "nextRunNumber" - 1 AS "runNumber"
  `;
  return inserted[0].runNumber;
}
