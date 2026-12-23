import { describe, expect, it } from "vitest";

import {
  generateProjectSlug,
  PROJECT_SLUG_FALLBACK,
} from "@/lib/slug/project-slug";
import type { Prisma } from "@/generated/prisma";

interface FakeProject {
  id: string;
  userId: string;
  slug: string | null;
  deletedAt: Date | null;
}

/**
 * Minimal stub of the slice of PrismaClient the helper touches
 * (`project.findMany` with a `startsWith` slug filter + userId scoping).
 *
 * The real query does not filter on `deletedAt`, so this stub must
 * not either — soft-deleted rows are part of the taken-set. It asserts the query
 * never carries a `deletedAt` clause to lock that in.
 */
function makeClient(rows: FakeProject[]): Prisma.TransactionClient {
  return {
    project: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        if ("deletedAt" in where) {
          throw new Error("generateProjectSlug must not filter on deletedAt");
        }
        const userId = where.userId as string;
        const startsWith = (where.slug as { startsWith: string }).startsWith;
        const notId =
          (where.id as { not: string } | undefined)?.not ?? undefined;
        return rows.filter(
          (r) =>
            r.userId === userId &&
            r.slug?.startsWith(startsWith) &&
            (notId === undefined || r.id !== notId)
        );
      },
    },
  } as unknown as Prisma.TransactionClient;
}

describe("generateProjectSlug", () => {
  it("transliterates and lowercases diacritics", async () => {
    const slug = await generateProjectSlug("Crème Brûlée", {
      userId: "u1",
      client: makeClient([]),
    });
    expect(slug).toBe("creme-brulee");
  });

  it("falls back to `project` for emoji-only names", async () => {
    const slug = await generateProjectSlug("🚀🎉", {
      userId: "u1",
      client: makeClient([]),
    });
    expect(slug).toBe(PROJECT_SLUG_FALLBACK);
  });

  it("falls back to `project` for CJK-only names", async () => {
    const slug = await generateProjectSlug("日本語", {
      userId: "u1",
      client: makeClient([]),
    });
    expect(slug).toBe(PROJECT_SLUG_FALLBACK);
  });

  it("appends -2, -3 on collision within the same user", async () => {
    const rows: FakeProject[] = [
      { id: "p1", userId: "u1", slug: "my-app", deletedAt: null },
      { id: "p2", userId: "u1", slug: "my-app-2", deletedAt: null },
    ];
    const slug = await generateProjectSlug("My App", {
      userId: "u1",
      client: makeClient(rows),
    });
    expect(slug).toBe("my-app-3");
  });

  it("scopes collisions to the user (other users don't conflict)", async () => {
    const rows: FakeProject[] = [
      { id: "p1", userId: "other", slug: "my-app", deletedAt: null },
    ];
    const slug = await generateProjectSlug("My App", {
      userId: "u1",
      client: makeClient(rows),
    });
    expect(slug).toBe("my-app");
  });

  it("includes soft-deleted rows in the taken-set", async () => {
    // A soft-deleted project still holds `my-app` under the non-partial unique
    // constraint, so the next create must suffix rather than return the taken slug.
    const rows: FakeProject[] = [
      { id: "p1", userId: "u1", slug: "my-app", deletedAt: new Date() },
    ];
    const slug = await generateProjectSlug("My App", {
      userId: "u1",
      client: makeClient(rows),
    });
    expect(slug).toBe("my-app-2");
  });

  it("suffixes past a soft-deleted holder on rename while still excluding self", async () => {
    const rows: FakeProject[] = [
      { id: "p1", userId: "u1", slug: "my-app", deletedAt: new Date() }, // soft-deleted holder
      { id: "p2", userId: "u1", slug: "other", deletedAt: null }, // the row being renamed
    ];
    const slug = await generateProjectSlug("My App", {
      userId: "u1",
      excludeId: "p2",
      client: makeClient(rows),
    });
    expect(slug).toBe("my-app-2");
  });

  it("excludes the row's own id (rename to same effective slug is stable)", async () => {
    const rows: FakeProject[] = [
      { id: "p1", userId: "u1", slug: "my-app", deletedAt: null },
    ];
    const slug = await generateProjectSlug("My App", {
      userId: "u1",
      excludeId: "p1",
      client: makeClient(rows),
    });
    expect(slug).toBe("my-app");
  });
});
