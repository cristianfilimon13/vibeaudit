import { Prisma } from "@/generated/prisma";

/** Hard bound on same-day disambiguation suffix scans. */
const MAX_RUNS_PER_DAY = 10_000;

export interface GenerateRunSlugArgs {
  /** Project the run belongs to — run slugs are unique per project. */
  projectId: string;
  /** Run creation timestamp; the slug is frozen from this value. */
  createdAt: Date;
  /** PrismaClient or an interactive transaction client. */
  client: Prisma.TransactionClient;
}

/** Format a date as a UTC `YYYY-MM-DD` string (deterministic, server-tz-independent). */
export function formatRunDateUTC(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Compute a frozen, URL-safe slug for an audit run: the run's UTC creation date.
 *
 * The first run of a given UTC day gets the bare date (`2026-06-16`); subsequent
 * runs that day get `_2`, `_3`, … The suffix is derived from the highest existing
 * index for the project on that day — including soft-deleted runs, since
 * `@@unique([projectId, slug])` covers them. Deleting a run leaves a hole in the
 * sequence on purpose (slugs are frozen and never reassigned).
 *
 * The write path must still guard against `P2002` for the rare same-instant race;
 * its bounded retry re-invokes this helper to pick the next free suffix.
 */
export async function generateRunSlug({
  projectId,
  createdAt,
  client,
}: GenerateRunSlugArgs): Promise<string> {
  const date = formatRunDateUTC(createdAt);

  const sameDay = await client.auditRun.findMany({
    where: { projectId, slug: { startsWith: date } },
    select: { slug: true },
    take: MAX_RUNS_PER_DAY,
  });

  let maxIndex = 0;
  for (const { slug } of sameDay) {
    if (!slug) continue;
    if (slug === date) {
      maxIndex = Math.max(maxIndex, 1);
      continue;
    }
    const suffix = slug.startsWith(`${date}_`) ? slug.slice(date.length + 1) : null;
    if (suffix && /^\d+$/.test(suffix)) {
      maxIndex = Math.max(maxIndex, Number(suffix));
    }
  }

  const nextIndex = maxIndex + 1;
  return nextIndex === 1 ? date : `${date}_${nextIndex}`;
}
