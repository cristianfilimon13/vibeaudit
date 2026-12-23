import { describe, expect, it } from "vitest";
import { withTx } from "./helpers/tx-fixture";

// saveEmailSettings (src/lib/notifications/email-config.ts) changes only the
// sender with an updateMany conditioned on the jsonb value it read. The unit
// tests use an in-memory table; this proves Postgres applies the condition.
const KEY = "test.conditional-update";
const READ = { apiKeyEncrypted: "v1:read", sender: "A <a@acme.dev>" };
const NEXT = { ...READ, sender: "B <b@acme.dev>" };

describe("app_settings — update conditioned on the jsonb value", () => {
  it("updates the row while it is still the value read, whatever the key order", async () => {
    await withTx(async (tx) => {
      await tx.appSetting.create({ data: { key: KEY, value: READ } });

      const { count } = await tx.appSetting.updateMany({
        where: {
          key: KEY,
          value: { equals: { sender: READ.sender, apiKeyEncrypted: READ.apiKeyEncrypted } },
        },
        data: { value: NEXT },
      });

      expect(count).toBe(1);
      expect((await tx.appSetting.findUnique({ where: { key: KEY } }))?.value).toEqual(NEXT);
    });
  });

  it("changes nothing when the row changed after the read", async () => {
    await withTx(async (tx) => {
      const rotated = { apiKeyEncrypted: "v1:rotated", sender: READ.sender };
      await tx.appSetting.create({ data: { key: KEY, value: rotated } });

      const { count } = await tx.appSetting.updateMany({
        where: { key: KEY, value: { equals: READ } },
        data: { value: NEXT },
      });

      expect(count).toBe(0);
      expect((await tx.appSetting.findUnique({ where: { key: KEY } }))?.value).toEqual(rotated);
    });
  });

  it("creates nothing when the row is gone", async () => {
    await withTx(async (tx) => {
      const { count } = await tx.appSetting.updateMany({
        where: { key: KEY, value: { equals: READ } },
        data: { value: NEXT },
      });

      expect(count).toBe(0);
      expect(await tx.appSetting.findUnique({ where: { key: KEY } })).toBeNull();
    });
  });
});
