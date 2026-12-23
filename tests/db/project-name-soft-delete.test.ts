import { describe, expect, it } from "vitest";

import { withTx } from "./helpers/tx-fixture";
import type { TxClient } from "./helpers/tx-fixture";

// A deleted project must free its name. DELETE /api/projects/[id] is a soft
// delete (it sets only `deletedAt`), so the name uniqueness must ignore
// soft-deleted rows. Before the fix, `@@unique([userId, name])` covered them,
// and re-adding a deleted project under its old name answered "A project with
// this name already exists".
//
// A unique violation aborts the Postgres transaction, so every refusal is the
// LAST statement of its withTx block (which rolls back anyway).

async function makeUser(tx: TxClient, email: string) {
  return tx.user.create({ data: { email } });
}

async function softDelete(tx: TxClient, id: string) {
  await tx.project.update({ where: { id }, data: { deletedAt: new Date() } });
}

describe("project name vs soft-deleted rows (real DB)", () => {
  it("create → soft-delete → create the same name succeeds", async () => {
    await withTx(async (tx) => {
      const user = await makeUser(tx, "name-sd-create@test.local");
      const first = await tx.project.create({
        data: { userId: user.id, name: "My App", slug: "my-app", repoPath: "/tmp/a" },
      });
      await softDelete(tx, first.id);

      const second = await tx.project.create({
        data: { userId: user.id, name: "My App", slug: "my-app-2", repoPath: "/tmp/a" },
      });

      expect(second.name).toBe("My App");
      expect(second.id).not.toBe(first.id);
    });
  });

  it("a rename onto the name of a soft-deleted project succeeds", async () => {
    await withTx(async (tx) => {
      const user = await makeUser(tx, "name-sd-rename@test.local");
      const holder = await tx.project.create({
        data: { userId: user.id, name: "My App", slug: "my-app", repoPath: "/tmp/h" },
      });
      await softDelete(tx, holder.id);
      const live = await tx.project.create({
        data: { userId: user.id, name: "Other", slug: "other", repoPath: "/tmp/o" },
      });

      const renamed = await tx.project.update({
        where: { id: live.id },
        data: { name: "My App" },
      });

      expect(renamed.name).toBe("My App");
    });
  });

  it("two live projects of one user still cannot share a name", async () => {
    await withTx(async (tx) => {
      const user = await makeUser(tx, "name-live-dup@test.local");
      await tx.project.create({
        data: { userId: user.id, name: "My App", slug: "my-app", repoPath: "/tmp/a" },
      });

      await expect(
        tx.project.create({
          data: { userId: user.id, name: "My App", slug: "my-app-2", repoPath: "/tmp/b" },
        })
      ).rejects.toMatchObject({ code: "P2002" });
    });
  });

  it("two users can each have a live project with the same name", async () => {
    await withTx(async (tx) => {
      const alice = await makeUser(tx, "name-alice@test.local");
      const bob = await makeUser(tx, "name-bob@test.local");
      await tx.project.create({
        data: { userId: alice.id, name: "My App", slug: "my-app", repoPath: "/tmp/a" },
      });

      const bobs = await tx.project.create({
        data: { userId: bob.id, name: "My App", slug: "my-app", repoPath: "/tmp/b" },
      });

      expect(bobs.userId).toBe(bob.id);
    });
  });
});
