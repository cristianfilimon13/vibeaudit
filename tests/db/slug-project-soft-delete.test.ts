import { describe, expect, it } from "vitest";

import { generateProjectSlug } from "@/lib/slug/project-slug";
import { withSlugRetry } from "@/lib/slug/retry";
import { withTx } from "./helpers/tx-fixture";
import type { TxClient } from "./helpers/tx-fixture";

// Real-DB proof that the project slug generator agrees with the
// non-partial `@@unique([userId, slug])` constraint, which covers soft-deleted
// rows. The trigger is two DIFFERENT names that slugify to the same base (the
// literal "same name" case fails earlier on `@@unique([userId, name])`); the
// soft-deleted holder of `my-app` must push the new project to `my-app-2` rather
// than colliding into a P2002 retry loop and a 500.
//
// These run only under `npm run test:db` (real Postgres); the main suite mocks
// prisma and cannot exercise the actual constraint.

async function makeUser(tx: TxClient, email: string) {
  return tx.user.create({ data: { email } });
}

describe("project slug vs soft-deleted rows (real DB)", () => {
  it("create → soft-delete → create a same-slug name yields my-app-2, not a P2002 loop", async () => {
    await withTx(async (tx) => {
      const user = await makeUser(tx, "slug-sd-create@test.local");

      // First project gets the bare slug, then is soft-deleted (row + slug remain).
      const firstSlug = await generateProjectSlug("My App", {
        userId: user.id,
        client: tx,
      });
      expect(firstSlug).toBe("my-app");
      const first = await tx.project.create({
        data: { userId: user.id, name: "My App", slug: firstSlug, repoPath: "/tmp/a" },
      });
      await tx.project.update({
        where: { id: first.id },
        data: { deletedAt: new Date() },
      });

      // A different name with the same slug base. withSlugRetry wraps the real
      // create: pre-fix this would loop (generator hands back the taken `my-app`)
      // and exhaust into a throw; post-fix it suffixes on the first attempt.
      const second = await withSlugRetry(async () => {
        const slug = await generateProjectSlug("My App!", {
          userId: user.id,
          client: tx,
        });
        return tx.project.create({
          data: { userId: user.id, name: "My App!", slug, repoPath: "/tmp/b" },
        });
      });

      expect(second.slug).toBe("my-app-2");
    });
  });

  it("rename onto a slug held by a soft-deleted project yields a suffix, not a collision", async () => {
    await withTx(async (tx) => {
      const user = await makeUser(tx, "slug-sd-rename@test.local");

      // A soft-deleted project still holding `my-app`.
      const holder = await tx.project.create({
        data: { userId: user.id, name: "Holder", slug: "my-app", repoPath: "/tmp/h" },
      });
      await tx.project.update({
        where: { id: holder.id },
        data: { deletedAt: new Date() },
      });

      // A live project we rename to a name slugifying to `my-app`.
      const live = await tx.project.create({
        data: { userId: user.id, name: "Other", slug: "other", repoPath: "/tmp/o" },
      });

      const renamedSlug = await generateProjectSlug("My App", {
        userId: user.id,
        excludeId: live.id,
        client: tx,
      });

      expect(renamedSlug).toBe("my-app-2");
    });
  });
});
