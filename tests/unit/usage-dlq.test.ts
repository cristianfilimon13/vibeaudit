import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
const error = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info, error, debug: vi.fn(), warn },
}));

const mockCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    apiUsage: {
      create: (...args: unknown[]) => mockCreate(...args),
    },
  },
}));

// An in-memory Redis with the list commands the DLQ uses. The lists outlive a
// drain, like the real server outlives a crashed worker. `failOnce` makes the
// next call of a command throw; for `lmove` the move happens first, as when
// the server ran the command and the reply was lost. `hang.when` makes a call
// whose command and arguments it matches never settle and change nothing, as a
// command does while the shared client waits for a lost server. `replyLost.when`
// lets the matched `lrem` or `eval` change the lists, then never settles, as
// when the server ran the command and the reply did not come back in time.
const redis = vi.hoisted(() => {
  const lists = new Map<string, string[]>();
  const failOnce = new Map<string, Error>();
  const hang: { when: ((command: string, args: unknown[]) => boolean) | null } = { when: null };
  const hangs = (command: string, args: unknown[]): boolean => hang.when?.(command, args) ?? false;
  const replyLost: { when: ((command: string, args: unknown[]) => boolean) | null } = { when: null };
  const losesReply = (command: string, args: unknown[]): boolean =>
    replyLost.when?.(command, args) ?? false;
  const never = <T>(): Promise<T> => new Promise<T>(() => {});
  const list = (key: string): string[] => {
    let values = lists.get(key);
    if (!values) {
      values = [];
      lists.set(key, values);
    }
    return values;
  };
  const takeFailure = (command: string): Error | undefined => {
    const failure = failOnce.get(command);
    failOnce.delete(command);
    return failure;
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
    failOnce,
    hang,
    replyLost,
    list,
    rpush: async (key: string, ...values: string[]): Promise<number> => {
      const failure = takeFailure("rpush");
      if (failure) throw failure;
      list(key).push(...values);
      return list(key).length;
    },
    llen: async (key: string): Promise<number> => {
      if (hangs("llen", [key])) return never();
      return list(key).length;
    },
    lmove: async (
      source: string,
      destination: string,
      from: "LEFT" | "RIGHT",
      to: "LEFT" | "RIGHT"
    ): Promise<string | null> => {
      if (hangs("lmove", [source, destination, from, to])) return never();
      const values = list(source);
      const value = from === "LEFT" ? values.shift() : values.pop();
      if (value === undefined) return null;
      if (to === "LEFT") list(destination).unshift(value);
      else list(destination).push(value);
      const failure = takeFailure("lmove");
      if (failure) throw failure;
      return value;
    },
    lrem: async (key: string, count: number, value: string): Promise<number> => {
      if (hangs("lrem", [key, count, value])) return never();
      const failure = takeFailure("lrem");
      if (failure) throw failure;
      if (count !== 1) throw new Error(`fake lrem supports count 1, got ${count}`);
      const removed = removeFirst(key, value);
      if (losesReply("lrem", [key, count, value])) return never();
      return removed;
    },
    // The replace script: LREM KEYS[1] 1 ARGV[1], then RPUSH KEYS[2] ARGV[2]
    // only when the old value was there. One atomic step on the server.
    eval: async (
      _script: string,
      numKeys: number,
      source: string,
      destination: string,
      oldValue: string,
      newValue: string
    ): Promise<number> => {
      if (hangs("eval", [source, destination, oldValue, newValue])) return never();
      const failure = takeFailure("eval");
      if (failure) throw failure;
      if (numKeys !== 2) throw new Error(`fake eval expects 2 keys, got ${numKeys}`);
      const removed = removeFirst(source, oldValue);
      if (removed === 1) list(destination).push(newValue);
      if (losesReply("eval", [source, destination, oldValue, newValue])) return never();
      return removed;
    },
  };
});

const mockRpush = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    rpush: (...args: unknown[]) => mockRpush(...args),
    llen: (key: string) => redis.llen(key),
    lmove: (source: string, destination: string, from: "LEFT" | "RIGHT", to: "LEFT" | "RIGHT") =>
      redis.lmove(source, destination, from, to),
    lrem: (key: string, count: number, value: string) => redis.lrem(key, count, value),
    eval: (
      script: string,
      numKeys: number,
      source: string,
      destination: string,
      oldValue: string,
      newValue: string
    ) => redis.eval(script, numKeys, source, destination, oldValue, newValue),
  }),
}));

import { Prisma } from "@/generated/prisma";
import {
  USAGE_DLQ_DEAD_KEY,
  USAGE_DLQ_KEY,
  USAGE_DLQ_MAX_ATTEMPTS,
  USAGE_DLQ_PROCESSING_KEY,
  USAGE_DLQ_PUSH_TIMEOUT_MS,
  drainUsageDlq,
  pushToUsageDlq,
  type UsageDlqRecord,
} from "@/lib/usage/dlq";
import { recordUsage } from "@/lib/usage/record";
import { REDIS_TIMEOUT_MS } from "@/lib/with-timeout";

// A row parked by the old code: no id, no createdAt, no attempts.
const LEGACY: Omit<UsageDlqRecord, "id" | "createdAt" | "attempts"> = {
  userId: "u1",
  projectId: "p1",
  auditRunId: "run-1",
  auditResultId: null,
  model: "claude-sonnet-4-6",
  kind: "AUDIT",
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 7,
  cacheCreationTokens: 3,
  costUsd: "0.012345",
  metadata: null,
};

const RECORD: UsageDlqRecord = {
  id: "cmabc0000000000000000001",
  createdAt: "2026-11-01T10:00:00.000Z",
  attempts: 0,
  ...LEGACY,
};

function record(overrides: Partial<UsageDlqRecord> = {}): UsageDlqRecord {
  return { ...RECORD, ...overrides };
}

function parked(key: string): UsageDlqRecord[] {
  return redis.list(key).map((raw) => JSON.parse(raw) as UsageDlqRecord);
}

function park(...records: object[]): void {
  redis.list(USAGE_DLQ_KEY).push(...records.map((r) => JSON.stringify(r)));
}

// The ledger behind the mocked create: a second row with the same id fails on
// the primary key, as Postgres does.
const ledger = new Map<string, Record<string, unknown>>();

function uniqueViolationOnId(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed on the fields: (`id`)", {
    code: "P2002",
    clientVersion: "test",
    meta: {
      modelName: "ApiUsage",
      driverAdapterError: {
        name: "DriverAdapterError",
        cause: {
          kind: "UniqueConstraintViolation",
          constraint: { index: "api_usage_pkey" },
          table: "api_usage",
        },
      },
    },
  });
}

function ledgerCreate({ data }: { data: Record<string, unknown> }) {
  const id = data.id as string;
  if (ledger.has(id)) return Promise.reject(uniqueViolationOnId());
  ledger.set(id, data);
  return Promise.resolve({ id });
}

beforeEach(() => {
  warn.mockReset();
  error.mockReset();
  info.mockReset();
  mockCreate.mockReset();
  mockCreate.mockImplementation(ledgerCreate);
  mockRpush.mockReset();
  mockRpush.mockImplementation((key: string, ...values: string[]) => redis.rpush(key, ...values));
  redis.lists.clear();
  redis.failOnce.clear();
  redis.hang.when = null;
  redis.replyLost.when = null;
  ledger.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("constants", () => {
  it("names the lists and the limits", () => {
    expect(USAGE_DLQ_KEY).toBe("usage:dlq");
    expect(USAGE_DLQ_PROCESSING_KEY).toBe("usage:dlq:processing");
    expect(USAGE_DLQ_DEAD_KEY).toBe("usage:dlq:dead");
    expect(USAGE_DLQ_MAX_ATTEMPTS).toBe(5);
    expect(USAGE_DLQ_PUSH_TIMEOUT_MS).toBe(5_000);
  });
});

describe("pushToUsageDlq", () => {
  it("rpushes a serialized record to the DLQ list", async () => {
    await pushToUsageDlq(RECORD);
    expect(mockRpush).toHaveBeenCalledWith(USAGE_DLQ_KEY, JSON.stringify(RECORD));
    expect(parked(USAGE_DLQ_KEY)).toEqual([RECORD]);
  });

  it("never throws when Redis is down, and logs the full row", async () => {
    mockRpush.mockRejectedValue(new Error("redis down"));
    await expect(pushToUsageDlq(RECORD)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      "usage_dlq_push_failed",
      expect.objectContaining({ id: RECORD.id, error: "redis down" })
    );
  });

  it("gives up on an rpush that never settles after 5 s and logs the full row", async () => {
    vi.useFakeTimers();
    mockRpush.mockReturnValue(new Promise(() => {}));

    let settled = false;
    const push = pushToUsageDlq(RECORD).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(USAGE_DLQ_PUSH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await push;
    expect(settled).toBe(true);

    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith("usage_dlq_push_failed", {
      error: expect.stringContaining("timed out"),
      id: RECORD.id,
      userId: "u1",
      projectId: "p1",
      auditRunId: "run-1",
      auditResultId: null,
      kind: "AUDIT",
      model: "claude-sonnet-4-6",
      input: 100,
      output: 50,
      cacheRead: 7,
      cacheCreation: 3,
      cost: "0.012345",
      metadata: null,
      createdAt: RECORD.createdAt,
      attempts: 0,
    });
  });
});

describe("recordUsage durability", () => {
  it("parks the row in the DLQ and logs usage_write_failure on create failure", async () => {
    mockCreate.mockRejectedValue(new Error("db down"));

    await recordUsage({
      userId: "u1",
      projectId: "p1",
      model: "claude-sonnet-4-6",
      kind: "AUDIT",
      inputTokens: 100,
      outputTokens: 50,
      costUsdOverride: 0.012345,
    });

    expect(warn).toHaveBeenCalledWith("usage_write_failure", expect.any(Object));
    expect(mockRpush).toHaveBeenCalledTimes(1);
    const [key, payload] = mockRpush.mock.calls[0];
    expect(key).toBe(USAGE_DLQ_KEY);
    const { data } = mockCreate.mock.calls[0][0];
    expect(JSON.parse(payload as string)).toMatchObject({
      id: data.id,
      createdAt: data.createdAt.toISOString(),
      attempts: 0,
      userId: "u1",
      projectId: "p1",
      kind: "AUDIT",
      costUsd: "0.012345",
    });
  });

  it("never throws when both Prisma and Redis fail", async () => {
    mockCreate.mockRejectedValue(new Error("db down"));
    mockRpush.mockRejectedValue(new Error("redis down"));

    await expect(
      recordUsage({
        userId: "u1",
        model: "claude-sonnet-4-6",
        kind: "AUDIT",
        inputTokens: 1,
        outputTokens: 1,
        costUsdOverride: 0.01,
      })
    ).resolves.toBeUndefined();
  });

  it("does not hang when the DB is down and Redis never answers", async () => {
    vi.useFakeTimers();
    mockCreate.mockRejectedValue(new Error("db down"));
    mockRpush.mockReturnValue(new Promise(() => {}));

    const call = recordUsage({
      userId: "u1",
      projectId: "p1",
      model: "claude-sonnet-4-6",
      kind: "AUDIT",
      inputTokens: 1,
      outputTokens: 1,
      costUsdOverride: 0.01,
    });
    await vi.advanceTimersByTimeAsync(USAGE_DLQ_PUSH_TIMEOUT_MS);

    await expect(call).resolves.toBeUndefined();
    const { data } = mockCreate.mock.calls[0][0];
    expect(error).toHaveBeenCalledWith(
      "usage_dlq_push_failed",
      expect.objectContaining({ id: data.id, createdAt: data.createdAt.toISOString() })
    );
  });
});

describe("drainUsageDlq", () => {
  it("moves each row to processing, writes it with its id and createdAt, then removes it", async () => {
    park(RECORD);
    mockCreate.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      // During the write the row sits in processing, nowhere else.
      expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
      expect(parked(USAGE_DLQ_PROCESSING_KEY)).toEqual([RECORD]);
      return ledgerCreate(args);
    });

    const result = await drainUsageDlq();

    expect(result).toEqual({ drained: 1, failed: 0 });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const data = mockCreate.mock.calls[0][0].data;
    expect(data.id).toBe(RECORD.id);
    expect(data.createdAt).toEqual(new Date(RECORD.createdAt));
    expect(data.userId).toBe("u1");
    expect(data.cacheReadTokens).toBe(7);
    expect(data.costUsd).toBeInstanceOf(Prisma.Decimal);
    expect(data.costUsd.toString()).toBe("0.012345");
    expect(data).not.toHaveProperty("attempts");
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
  });

  it("writes each parked row once per drain, up to the limit", async () => {
    park(record({ id: "c1" }), record({ id: "c2" }), record({ id: "c3" }));

    expect(await drainUsageDlq(2)).toEqual({ drained: 2, failed: 0 });
    expect([...ledger.keys()]).toEqual(["c1", "c2"]);
    expect(parked(USAGE_DLQ_KEY).map((r) => r.id)).toEqual(["c3"]);

    expect(await drainUsageDlq(2)).toEqual({ drained: 1, failed: 0 });
    expect([...ledger.keys()]).toEqual(["c1", "c2", "c3"]);
  });

  it("brings back a row left in processing by a crash after LMOVE and writes it", async () => {
    park(RECORD);
    redis.failOnce.set("lmove", new Error("connection lost"));

    await expect(drainUsageDlq()).rejects.toThrow("connection lost");
    expect(ledger.size).toBe(0);
    expect(parked(USAGE_DLQ_PROCESSING_KEY)).toEqual([RECORD]);

    expect(await drainUsageDlq()).toEqual({ drained: 1, failed: 0 });
    expect([...ledger.keys()]).toEqual([RECORD.id]);
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
  });

  it("loses no row when an exception stops the drain halfway", async () => {
    park(record({ id: "c1" }), record({ id: "c2" }), record({ id: "c3" }));
    // c1 is written; c2 is written but its removal from processing throws.
    mockCreate.mockImplementation((args: { data: Record<string, unknown> }) => {
      if (args.data.id === "c2") redis.failOnce.set("lrem", new Error("redis blip"));
      return ledgerCreate(args);
    });

    await expect(drainUsageDlq()).rejects.toThrow("redis blip");
    expect([...ledger.keys()]).toEqual(["c1", "c2"]);
    expect(parked(USAGE_DLQ_PROCESSING_KEY).map((r) => r.id)).toEqual(["c2"]);
    expect(parked(USAGE_DLQ_KEY).map((r) => r.id)).toEqual(["c3"]);

    mockCreate.mockImplementation(ledgerCreate);
    expect(await drainUsageDlq()).toEqual({ drained: 2, failed: 0 });
    expect([...ledger.keys()].sort()).toEqual(["c1", "c2", "c3"]);
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
  });

  it("counts a P2002 on the id as written and removes the row from processing", async () => {
    ledger.set(RECORD.id, { id: RECORD.id });
    park(RECORD);

    expect(await drainUsageDlq()).toEqual({ drained: 1, failed: 0 });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(ledger.size).toBe(1);
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_DEAD_KEY)).toEqual([]);
  });

  it("puts a failed row back on the queue with attempts + 1", async () => {
    park(RECORD);
    mockCreate.mockRejectedValue(new Error("still down"));

    expect(await drainUsageDlq()).toEqual({ drained: 0, failed: 1 });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(parked(USAGE_DLQ_KEY)).toEqual([record({ attempts: 1 })]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "usage_dlq_retry_failed",
      expect.objectContaining({ id: RECORD.id, attempts: 1, error: "still down" })
    );
  });

  it("moves a row to the dead list on its 5th failed drain and never retries it", async () => {
    park(RECORD);
    mockCreate.mockRejectedValue(new Error("still down"));

    for (let drain = 1; drain < USAGE_DLQ_MAX_ATTEMPTS; drain++) {
      expect(await drainUsageDlq()).toEqual({ drained: 0, failed: 1 });
      expect(parked(USAGE_DLQ_KEY)).toEqual([record({ attempts: drain })]);
    }
    expect(error).not.toHaveBeenCalled();

    expect(await drainUsageDlq()).toEqual({ drained: 0, failed: 1 });
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
    expect(parked(USAGE_DLQ_DEAD_KEY)).toEqual([record({ attempts: USAGE_DLQ_MAX_ATTEMPTS })]);
    expect(error).toHaveBeenCalledWith(
      "usage_dlq_dead",
      expect.objectContaining({
        id: RECORD.id,
        userId: "u1",
        projectId: "p1",
        cost: "0.012345",
        createdAt: RECORD.createdAt,
        attempts: USAGE_DLQ_MAX_ATTEMPTS,
        error: "still down",
      })
    );

    mockCreate.mockClear();
    expect(await drainUsageDlq()).toEqual({ drained: 0, failed: 0 });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(parked(USAGE_DLQ_DEAD_KEY)).toHaveLength(1);
  });

  it("completes a legacy row once, in processing, before the write", async () => {
    park(LEGACY);
    const before = Date.now();
    mockCreate.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      // The completed payload has replaced the legacy one before the write.
      const inProcessing = parked(USAGE_DLQ_PROCESSING_KEY);
      expect(inProcessing).toHaveLength(1);
      expect(inProcessing[0].id).toBe(args.data.id);
      expect(inProcessing[0].createdAt).toBe((args.data.createdAt as Date).toISOString());
      expect(inProcessing[0].attempts).toBe(0);
      return ledgerCreate(args);
    });
    // A crash after the write, before the removal from processing.
    redis.failOnce.set("lrem", new Error("worker killed"));

    await expect(drainUsageDlq()).rejects.toThrow("worker killed");
    const after = Date.now();
    expect(ledger.size).toBe(1);
    const [first] = mockCreate.mock.calls[0];
    expect(typeof first.data.id).toBe("string");
    expect(first.data.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(first.data.createdAt.getTime()).toBeLessThanOrEqual(after);

    // The next drain recovers the completed payload: same id, P2002, one row.
    expect(await drainUsageDlq()).toEqual({ drained: 1, failed: 0 });
    expect(mockCreate).toHaveBeenCalledTimes(2);
    const [second] = mockCreate.mock.calls[1];
    expect(second.data.id).toBe(first.data.id);
    expect(second.data.createdAt).toEqual(first.data.createdAt);
    expect(ledger.size).toBe(1);
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
  });

  it("keeps the id a legacy row got across failed drains", async () => {
    park(LEGACY);
    mockCreate.mockRejectedValue(new Error("still down"));

    await drainUsageDlq();
    const [afterFirst] = parked(USAGE_DLQ_KEY);
    expect(afterFirst.attempts).toBe(1);
    expect(typeof afterFirst.id).toBe("string");

    await drainUsageDlq();
    const [afterSecond] = parked(USAGE_DLQ_KEY);
    expect(afterSecond).toEqual({ ...afterFirst, attempts: 2 });
  });

  it("drops a row whose user was erased (FK violation)", async () => {
    park(RECORD);
    mockCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("FK violation", {
        code: "P2003",
        clientVersion: "test",
      })
    );

    expect(await drainUsageDlq()).toEqual({ drained: 0, failed: 1 });
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_DEAD_KEY)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "usage_dlq_dropped_fk_violation",
      expect.objectContaining({ id: RECORD.id, userId: "u1" })
    );
  });

  it("moves an entry it cannot read to the dead list", async () => {
    redis.list(USAGE_DLQ_KEY).push("{not json", JSON.stringify(RECORD));

    expect(await drainUsageDlq()).toEqual({ drained: 1, failed: 1 });
    expect(redis.list(USAGE_DLQ_DEAD_KEY)).toEqual(["{not json"]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
    expect(error).toHaveBeenCalledWith("usage_dlq_parse_failed", expect.any(Object));
  });
});

describe("drainUsageDlq when Redis never answers", () => {
  const fkViolation = () =>
    new Prisma.PrismaClientKnownRequestError("FK violation", { code: "P2003", clientVersion: "test" });

  // Each case parks what reaches one Redis command of the drain, then makes
  // that command never settle.
  it.each<{ name: string; setup: () => void; when: (command: string, args: unknown[]) => boolean }>([
    {
      name: "the move of a crashed drain's row back to the queue",
      setup: () => redis.list(USAGE_DLQ_PROCESSING_KEY).push(JSON.stringify(RECORD)),
      when: (command, args) => command === "lmove" && args[0] === USAGE_DLQ_PROCESSING_KEY,
    },
    {
      name: "the queue length",
      setup: () => park(RECORD),
      when: (command) => command === "llen",
    },
    {
      name: "the move of a queued row to processing",
      setup: () => park(RECORD),
      when: (command, args) => command === "lmove" && args[0] === USAGE_DLQ_KEY,
    },
    {
      name: "the move of an unreadable entry to the dead list",
      setup: () => redis.list(USAGE_DLQ_KEY).push("{not json"),
      when: (command, args) => command === "eval" && args[1] === USAGE_DLQ_DEAD_KEY,
    },
    {
      name: "the completion of a legacy row in processing",
      setup: () => park(LEGACY),
      when: (command, args) => command === "eval" && args[1] === USAGE_DLQ_PROCESSING_KEY,
    },
    {
      name: "the removal of a written row from processing",
      setup: () => park(RECORD),
      when: (command) => command === "lrem",
    },
    {
      name: "the removal of a row whose user was erased",
      setup: () => {
        park(RECORD);
        mockCreate.mockRejectedValue(fkViolation());
      },
      when: (command) => command === "lrem",
    },
    {
      name: "the return of a failed row to the queue",
      setup: () => {
        park(RECORD);
        mockCreate.mockRejectedValue(new Error("still down"));
      },
      when: (command, args) => command === "eval" && args[1] === USAGE_DLQ_KEY,
    },
  ])("rejects at the Redis deadline on $name", async ({ setup, when }) => {
    vi.useFakeTimers();
    setup();
    redis.hang.when = when;

    let outcome: string | undefined;
    const drain = drainUsageDlq().then(
      () => {
        outcome = "resolved";
      },
      (rejection: unknown) => {
        outcome = rejection instanceof Error ? rejection.message : String(rejection);
      }
    );

    await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS - 1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await drain;
    expect(outcome).toBe(`timed out after ${REDIS_TIMEOUT_MS} ms`);
  });
});

describe("drainUsageDlq when the reply of a row's last move comes too late", () => {
  const TIMED_OUT = `timed out after ${REDIS_TIMEOUT_MS} ms`;

  async function drainPastTheDeadline(): Promise<void> {
    vi.useFakeTimers();
    const drain = drainUsageDlq();
    const rejected = expect(drain).rejects.toThrow(TIMED_OUT);
    await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);
    await rejected;
  }

  it("still logs usage_dlq_dead, unconfirmed, for a row the server moved to the dead list", async () => {
    park(record({ attempts: USAGE_DLQ_MAX_ATTEMPTS - 1 }));
    mockCreate.mockRejectedValue(new Error("still down"));
    redis.replyLost.when = (command, args) => command === "eval" && args[1] === USAGE_DLQ_DEAD_KEY;

    await drainPastTheDeadline();

    expect(parked(USAGE_DLQ_DEAD_KEY)).toEqual([record({ attempts: USAGE_DLQ_MAX_ATTEMPTS })]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      "usage_dlq_dead",
      expect.objectContaining({
        id: RECORD.id,
        userId: "u1",
        attempts: USAGE_DLQ_MAX_ATTEMPTS,
        error: "still down",
        unconfirmed: true,
        redisError: TIMED_OUT,
      })
    );
  });

  it("still logs usage_dlq_parse_failed, unconfirmed, for an entry the server moved to the dead list", async () => {
    redis.list(USAGE_DLQ_KEY).push("{not json");
    redis.replyLost.when = (command, args) => command === "eval" && args[1] === USAGE_DLQ_DEAD_KEY;

    await drainPastTheDeadline();

    expect(redis.list(USAGE_DLQ_DEAD_KEY)).toEqual(["{not json"]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      "usage_dlq_parse_failed",
      expect.objectContaining({ list: USAGE_DLQ_DEAD_KEY, unconfirmed: true, redisError: TIMED_OUT })
    );
  });

  it("still logs usage_dlq_dropped_fk_violation, unconfirmed, for a row the server removed", async () => {
    park(RECORD);
    mockCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("FK violation", { code: "P2003", clientVersion: "test" })
    );
    redis.replyLost.when = (command) => command === "lrem";

    await drainPastTheDeadline();

    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "usage_dlq_dropped_fk_violation",
      expect.objectContaining({ id: RECORD.id, userId: "u1", unconfirmed: true, redisError: TIMED_OUT })
    );
  });

  it("logs the confirmed events without the unconfirmed mark", async () => {
    park(record({ attempts: USAGE_DLQ_MAX_ATTEMPTS - 1 }));
    mockCreate.mockRejectedValue(new Error("still down"));

    expect(await drainUsageDlq()).toEqual({ drained: 0, failed: 1 });

    expect(error).toHaveBeenCalledTimes(1);
    const [event, fields] = error.mock.calls[0];
    expect(event).toBe("usage_dlq_dead");
    expect(fields).not.toHaveProperty("unconfirmed");
    expect(fields).not.toHaveProperty("redisError");
  });
});
