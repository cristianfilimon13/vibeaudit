import { isDeepStrictEqual } from "node:util";

// An in-memory `app_settings` table for tests that mock `@/lib/prisma`.
// Use it from a `vi.mock("@/lib/prisma", ...)` factory:
//   prisma: { appSetting: appSettingsStore.delegate }
// and read or seed `appSettingsStore.rows` from the test.

type Where = { where: { key: string } };

const rows = new Map<string, unknown>();
let pendingAfterRead: (() => void) | null = null;

function row(key: string) {
  return rows.has(key) ? { key, value: rows.get(key) } : null;
}

export const appSettingsStore = {
  rows,
  /**
   * Runs `hook` once, right after the next read returns: a write from another
   * request that lands between a read and the write that follows it.
   */
  afterNextRead(hook: () => void) {
    pendingAfterRead = hook;
  },
  delegate: {
    async findUnique({ where }: Where) {
      const found = row(where.key);
      const hook = pendingAfterRead;
      pendingAfterRead = null;
      hook?.();
      return found;
    },
    async upsert({
      where,
      create,
      update,
    }: Where & { create: { key: string; value: unknown }; update: { value: unknown } }) {
      rows.set(where.key, rows.has(where.key) ? update.value : create.value);
      return row(where.key);
    },
    // Postgres compares jsonb by value, not by key order: so does this.
    async updateMany({
      where,
      data,
    }: {
      where: { key: string; value?: { equals: unknown } };
      data: { value: unknown };
    }) {
      if (!rows.has(where.key)) return { count: 0 };
      if (where.value && !isDeepStrictEqual(rows.get(where.key), where.value.equals)) {
        return { count: 0 };
      }
      rows.set(where.key, data.value);
      return { count: 1 };
    },
    async deleteMany({ where }: Where) {
      return { count: rows.delete(where.key) ? 1 : 0 };
    },
  },
};
