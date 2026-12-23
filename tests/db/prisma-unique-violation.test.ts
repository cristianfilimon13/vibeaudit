import { describe, expect, it } from "vitest";

import { uniqueViolationFields } from "@/lib/prisma-errors";
import { isSlugUniqueViolation } from "@/lib/slug/retry";

import { withTx } from "./helpers/tx-fixture";

// A real P2002 from @prisma/adapter-pg carries no `meta.target`: the columns sit
// in `meta.driverAdapterError.cause.constraint.fields`. The slug-race retry and
// the route error mapping must read that shape, or a slug race is never retried.
//
// A unique violation aborts the Postgres transaction, so each refused write is
// the LAST statement of its withTx block (which rolls back anyway).

describe("unique violations from the real driver adapter", () => {
  it("a project slug collision reads as a slug violation", async () => {
    await withTx(async (tx) => {
      const user = await tx.user.create({ data: { email: "uv-slug@test.local" } });
      await tx.project.create({
        data: { userId: user.id, name: "One", slug: "same", repoPath: "/tmp/one" },
      });

      const error: unknown = await tx.project
        .create({
          data: { userId: user.id, name: "Two", slug: "same", repoPath: "/tmp/two" },
        })
        .catch((e: unknown) => e);

      expect(error).toMatchObject({ code: "P2002" });
      expect(uniqueViolationFields(error)).toEqual(["userId", "slug"]);
      expect(isSlugUniqueViolation(error)).toBe(true);
    });
  });

  it("a live project name collision does not read as a slug violation", async () => {
    await withTx(async (tx) => {
      const user = await tx.user.create({ data: { email: "uv-name@test.local" } });
      await tx.project.create({
        data: { userId: user.id, name: "Same", slug: "one", repoPath: "/tmp/one" },
      });

      const error: unknown = await tx.project
        .create({
          data: { userId: user.id, name: "Same", slug: "two", repoPath: "/tmp/two" },
        })
        .catch((e: unknown) => e);

      expect(error).toMatchObject({ code: "P2002" });
      expect(uniqueViolationFields(error)).toEqual(["userId", "name"]);
      expect(isSlugUniqueViolation(error)).toBe(false);
    });
  });
});
