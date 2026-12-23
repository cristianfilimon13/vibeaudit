import { describe, expect, it } from "vitest";
import { dbClient } from "./setup";
import { withTx } from "./helpers/tx-fixture";

describe("real-DB transaction fixture", () => {
  it("rolls back rows created inside withTx", async () => {
    const email = "rollback-smoke@example.com";

    const createdId = await withTx(async (tx) => {
      const user = await tx.user.create({
        data: { email },
      });

      await expect(tx.user.findUnique({ where: { email } })).resolves.toMatchObject({
        id: user.id,
      });

      return user.id;
    });

    await expect(
      dbClient.user.findFirst({
        where: { id: createdId },
      }),
    ).resolves.toBeNull();
  });

  it("rolls back rows and rethrows when the transaction callback fails", async () => {
    const email = "rollback-error-smoke@example.com";

    await expect(
      withTx(async (tx) => {
        await tx.user.create({
          data: { email },
        });

        throw new Error("callback failed");
      }),
    ).rejects.toThrow("callback failed");

    await expect(
      dbClient.user.findUnique({
        where: { email },
      }),
    ).resolves.toBeNull();
  });
});
