import { describe, expect, it } from "vitest";

import { formatRunDateUTC, generateRunSlug } from "@/lib/slug/run-slug";
import type { Prisma } from "@/generated/prisma";

interface FakeRun {
  projectId: string;
  slug: string | null;
}

/** Minimal stub of `auditRun.findMany` with a `slug.startsWith` filter. */
function makeClient(rows: FakeRun[]): Prisma.TransactionClient {
  return {
    auditRun: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        const projectId = where.projectId as string;
        const startsWith = (where.slug as { startsWith: string }).startsWith;
        return rows.filter(
          (r) => r.projectId === projectId && r.slug?.startsWith(startsWith)
        );
      },
    },
  } as unknown as Prisma.TransactionClient;
}

describe("formatRunDateUTC", () => {
  it("formats as UTC YYYY-MM-DD regardless of local time", () => {
    expect(formatRunDateUTC(new Date("2026-06-16T23:30:00Z"))).toBe("2026-06-16");
  });

  it("uses the UTC day for a near-midnight timestamp", () => {
    // 2026-06-16T23:30:00-05:00 is 2026-06-17T04:30Z → UTC day is the 17th.
    expect(formatRunDateUTC(new Date("2026-06-16T23:30:00-05:00"))).toBe(
      "2026-06-17"
    );
  });
});

describe("generateRunSlug", () => {
  const createdAt = new Date("2026-06-16T10:00:00Z");

  it("returns the bare date for the first run of the day", async () => {
    const slug = await generateRunSlug({
      projectId: "p1",
      createdAt,
      client: makeClient([]),
    });
    expect(slug).toBe("2026-06-16");
  });

  it("returns _2 for the second same-day run", async () => {
    const slug = await generateRunSlug({
      projectId: "p1",
      createdAt,
      client: makeClient([{ projectId: "p1", slug: "2026-06-16" }]),
    });
    expect(slug).toBe("2026-06-16_2");
  });

  it("derives the next index from the highest existing suffix (holes not reused)", async () => {
    const slug = await generateRunSlug({
      projectId: "p1",
      createdAt,
      client: makeClient([
        { projectId: "p1", slug: "2026-06-16" },
        { projectId: "p1", slug: "2026-06-16_3" }, // _2 was deleted → hole
      ]),
    });
    expect(slug).toBe("2026-06-16_4");
  });

  it("scopes to the project (another project's same-day runs don't count)", async () => {
    const slug = await generateRunSlug({
      projectId: "p1",
      createdAt,
      client: makeClient([{ projectId: "p2", slug: "2026-06-16" }]),
    });
    expect(slug).toBe("2026-06-16");
  });

  it("freezes the slug to the createdAt UTC date", async () => {
    const slug = await generateRunSlug({
      projectId: "p1",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      client: makeClient([]),
    });
    expect(slug).toBe("2026-01-01");
  });
});
