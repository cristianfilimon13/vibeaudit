/**
 * A parked ledger row drains into the real api_usage table with the id and the
 * call time it got from recordUsage. The drain runs against the real Postgres;
 * Redis is an in-memory list store, so the test never touches the keys of a
 * running instance.
 */
import { afterEach, expect, it, vi } from "vitest";

import { Prisma } from "@/generated/prisma";
import { assertWithinCap } from "@/lib/usage/enforce";
import { USAGE_DLQ_KEY, USAGE_DLQ_PROCESSING_KEY, drainUsageDlq, type UsageDlqRecord } from "@/lib/usage/dlq";

import { dbClient } from "../setup";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const dbState = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) {
          throw new Error("Real-DB test client is not set");
        }
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The list commands the drain uses, on an in-memory store. `failLremOnce`
// stops the drain after a write and before the removal from processing, as a
// crash there would.
const redis = vi.hoisted(() => {
  const lists = new Map<string, string[]>();
  const state = { failLremOnce: false };
  const list = (key: string): string[] => {
    let values = lists.get(key);
    if (!values) {
      values = [];
      lists.set(key, values);
    }
    return values;
  };
  const removeFirst = (key: string, value: string): number => {
    const values = list(key);
    const index = values.indexOf(value);
    if (index === -1) return 0;
    values.splice(index, 1);
    return 1;
  };
  return {
    lists,
    state,
    list,
    connection: {
      rpush: async (key: string, ...values: string[]) => list(key).push(...values),
      llen: async (key: string) => list(key).length,
      lmove: async (source: string, destination: string, from: "LEFT" | "RIGHT", to: "LEFT" | "RIGHT") => {
        const values = list(source);
        const value = from === "LEFT" ? values.shift() : values.pop();
        if (value === undefined) return null;
        if (to === "LEFT") list(destination).unshift(value);
        else list(destination).push(value);
        return value;
      },
      lrem: async (key: string, _count: number, value: string) => {
        if (state.failLremOnce) {
          state.failLremOnce = false;
          throw new Error("worker killed");
        }
        return removeFirst(key, value);
      },
      eval: async (
        _script: string,
        _numKeys: number,
        source: string,
        destination: string,
        oldValue: string,
        newValue: string,
      ) => {
        const removed = removeFirst(source, oldValue);
        if (removed === 1) list(destination).push(newValue);
        return removed;
      },
    },
  };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => redis.connection,
}));

const DAY_MS = 24 * 60 * 60 * 1_000;

afterEach(() => {
  redis.lists.clear();
  redis.state.failLremOnce = false;
  dbState.client = null;
  vi.useRealTimers();
});

function parkedRecord(fields: Omit<UsageDlqRecord, "attempts">): string {
  return JSON.stringify({ ...fields, attempts: 0 });
}

it("counts a drained row in the cycle of its call, not the cycle of the drain", async () => {
  await withTx(async (tx: TxClient) => {
    dbState.client = tx;
    const suffix = crypto.randomUUID();
    const now = Date.now();
    // Created 40 days ago: the current cycle started 10 days ago.
    const projectCreatedAt = new Date(now - 40 * DAY_MS);
    const cycleBoundary = new Date(projectCreatedAt.getTime() + 30 * DAY_MS);
    const callTime = new Date(cycleBoundary.getTime() - 60 * 60 * 1_000);

    const user = await tx.user.create({ data: { email: `ledger-dlq-${suffix}@example.com` } });
    const project = await tx.project.create({
      data: {
        userId: user.id,
        name: "Ledger DLQ",
        slug: `ledger-dlq-${suffix}`,
        repoPath: "/tmp/ledger-dlq",
        monthlyUsdCap: new Prisma.Decimal(10),
        createdAt: projectCreatedAt,
      },
    });

    // A row parked an hour before the boundary, drained now.
    const id = `cledgerdlq${suffix.replace(/-/g, "").slice(0, 15)}`;
    redis.list(USAGE_DLQ_KEY).push(
      parkedRecord({
        id,
        createdAt: callTime.toISOString(),
        userId: user.id,
        projectId: project.id,
        auditRunId: null,
        auditResultId: null,
        model: "claude-sonnet-4-6",
        kind: "AUDIT",
        inputTokens: 2_000,
        outputTokens: 200,
        cacheReadTokens: null,
        cacheCreationTokens: null,
        costUsd: "3.5",
        metadata: null,
      }),
    );

    expect(await drainUsageDlq()).toEqual({ drained: 1, failed: 0 });

    const row = await tx.apiUsage.findUniqueOrThrow({ where: { id } });
    expect(row.createdAt.toISOString()).toBe(callTime.toISOString());
    expect(row.createdAt.getTime()).toBeLessThan(cycleBoundary.getTime());
    expect(row.costUsd.toString()).toBe("3.5");

    // The drain ran in the current cycle; the row is not in it.
    const current = await assertWithinCap({ projectId: project.id, estimatedCost: new Prisma.Decimal(0) });
    expect(current.currentSpend.toString()).toBe("0");

    // Seen from inside the old cycle, the drained row is there.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(cycleBoundary.getTime() - 1_000));
    const old = await assertWithinCap({ projectId: project.id, estimatedCost: new Prisma.Decimal(0) });
    expect(old.currentSpend.toString()).toBe("3.5");
  });
});

it("writes a row once when the drain crashes after the write: the replay gets P2002 on the id", async () => {
  // Not in a rolled-back transaction: a unique violation aborts the
  // transaction, and the test reads the table after it.
  dbState.client = dbClient;
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({ data: { email: `ledger-dlq-dup-${suffix}@example.com` } });
  try {
    const legacy = {
      userId: user.id,
      projectId: null,
      auditRunId: null,
      auditResultId: null,
      model: "claude-sonnet-4-6",
      kind: "AUDIT",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      costUsd: "0.0001",
      metadata: null,
    };
    // A row parked by the old code: no id, no createdAt, no attempts.
    redis.list(USAGE_DLQ_KEY).push(JSON.stringify(legacy));
    redis.state.failLremOnce = true;

    await expect(drainUsageDlq()).rejects.toThrow("worker killed");
    const [completed] = redis.list(USAGE_DLQ_PROCESSING_KEY).map((raw) => JSON.parse(raw) as UsageDlqRecord);
    expect(completed.id).toEqual(expect.any(String));

    // The replay writes the same id: Postgres refuses it, the drain counts it as written.
    expect(await drainUsageDlq()).toEqual({ drained: 1, failed: 0 });
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);

    const rows = await dbClient.apiUsage.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(completed.id);
    expect(rows[0].createdAt.toISOString()).toBe(completed.createdAt);

    // The same id written a second time, straight to the table: P2002, still one row.
    const duplicate: unknown = await dbClient.apiUsage
      .create({
        data: {
          id: completed.id,
          userId: user.id,
          model: "claude-sonnet-4-6",
          kind: "AUDIT",
          inputTokens: 10,
          outputTokens: 5,
          costUsd: new Prisma.Decimal("0.0001"),
        },
      })
      .catch((e: unknown) => e);
    expect(duplicate).toMatchObject({ code: "P2002" });
    expect(await dbClient.apiUsage.count({ where: { userId: user.id } })).toBe(1);
  } finally {
    await dbClient.user.delete({ where: { id: user.id } });
  }
});
