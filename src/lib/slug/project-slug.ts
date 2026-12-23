import slugify from "@sindresorhus/slugify";
import { Prisma } from "@/generated/prisma";

/**
 * Maximum collision suffix attempts. A user reaching `name-1000` is pathological;
 * we surface a hard error rather than loop unbounded.
 */
const MAX_COLLISION_SUFFIX = 1000;

/** Fallback when a name slugifies to empty (e.g. emoji- or CJK-only names). */
export const PROJECT_SLUG_FALLBACK = "project";

export interface GenerateProjectSlugArgs {
  /** Owner of the project — slugs are unique per user. */
  userId: string;
  /** Exclude this project's own row (rename: don't collide with self). */
  excludeId?: string;
  /** PrismaClient or an interactive transaction client. */
  client: Prisma.TransactionClient;
}

/**
 * Compute a collision-free, URL-safe slug for a project name, scoped to the user.
 *
 * - `slugify` lowercases and transliterates the full Unicode range to ASCII.
 * - Empty result (emoji/CJK-only names) falls back to `project`.
 * - On collision within the user's projects, appends `-2`, `-3`, … (excluding the
 *   row's own id so a rename to the same effective slug is a no-op).
 *
 * The taken-set INCLUDES soft-deleted rows, matching the non-partial
 * `@@unique([userId, slug])` constraint (which also covers them) — so a slug held
 * by a soft-deleted project is correctly suffixed here rather than returned as free
 * and then bouncing off `P2002` into a no-op retry loop. The caller's `withSlugRetry`
 * is now reserved for a genuine concurrent insert: a freshly-committed row this
 * query didn't yet see.
 */
export async function generateProjectSlug(
  name: string,
  { userId, excludeId, client }: GenerateProjectSlugArgs
): Promise<string> {
  const base = slugify(name) || PROJECT_SLUG_FALLBACK;

  const taken = new Set(
    (
      await client.project.findMany({
        where: {
          userId,
          // NO deletedAt filter — the unique constraint covers
          // soft-deleted rows, so the taken-set must too (else we hand back a
          // slug a soft-deleted row holds → P2002 → same-candidate retry loop).
          slug: { startsWith: base },
          ...(excludeId ? { id: { not: excludeId } } : {}),
        },
        select: { slug: true },
        take: MAX_COLLISION_SUFFIX + 1,
      })
    ).flatMap((row) => (row.slug ? [row.slug] : []))
  );

  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix <= MAX_COLLISION_SUFFIX; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }

  throw new Error(
    `Could not generate a unique project slug for "${name}" (exhausted ${MAX_COLLISION_SUFFIX} suffixes)`
  );
}
