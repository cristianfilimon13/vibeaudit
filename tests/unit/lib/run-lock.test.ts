import { beforeEach, describe, expect, it, vi } from "vitest";

const connectMock = vi.hoisted(() => vi.fn());
const endMock = vi.hoisted(() => vi.fn());
const queryMock = vi.hoisted(() => vi.fn());
const clientCtorMock = vi.hoisted(() => vi.fn());

vi.mock("pg", () => ({
  Client: class {
    constructor(...args: unknown[]) {
      clientCtorMock(...args);
    }
    connect(...args: unknown[]) {
      return connectMock(...args);
    }
    query(...args: unknown[]) {
      return queryMock(...args);
    }
    end(...args: unknown[]) {
      return endMock(...args);
    }
  },
}));

import { acquireRunLock } from "@/lib/queue/run-lock";

describe("acquireRunLock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATABASE_URL = "postgresql://user:pass@localhost:5448/vibeaudit";
    connectMock.mockResolvedValue(undefined);
    endMock.mockResolvedValue(undefined);
  });

  it("acquires and releases an advisory lock with a dedicated pg client", async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ locked: true }] })
      .mockResolvedValueOnce({ rows: [{ pg_advisory_unlock: true }] });

    const lock = await acquireRunLock("run-1");

    expect(lock.held).toBe(true);
    expect(clientCtorMock).toHaveBeenCalledWith({
      connectionString: "postgresql://user:pass@localhost:5448/vibeaudit",
    });
    await lock.release();
    expect(queryMock).toHaveBeenNthCalledWith(
      1,
      "SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked",
      [15001, "run-1"]
    );
    expect(queryMock).toHaveBeenNthCalledWith(
      2,
      "SELECT pg_advisory_unlock($1, hashtext($2))",
      [15001, "run-1"]
    );
    expect(endMock).toHaveBeenCalledTimes(1);
  });

  it("returns a non-held handle and closes the connection when the lock is busy", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ locked: false }] });

    const lock = await acquireRunLock("run-1");

    expect(lock.held).toBe(false);
    expect(endMock).toHaveBeenCalledTimes(1);
    await expect(lock.release()).resolves.toBeUndefined();
  });
});
