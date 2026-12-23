import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const logMock = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      update: (...args: unknown[]) => mockAuditRunUpdate(...args),
      updateMany: (...args: unknown[]) => mockAuditRunUpdateMany(...args),
    },
  },
}));

vi.mock("@/lib/logger", () => ({ log: logMock }));

import {
  startAuditRunHeartbeat,
  withAuditRunHeartbeat,
} from "@/lib/audit/run-heartbeat";

type UpdateData = { updatedAt?: Date; lastProgressAt?: Date };
type StatusFilter = { in?: string[]; notIn?: string[] };
type UpdateArgs = { where: { id: string; status?: StatusFilter }; data: UpdateData };

function statusMatches(filter: StatusFilter | undefined, status: string): boolean {
  if (!filter) return true;
  if (filter.in && !filter.in.includes(status)) return false;
  if (filter.notIn && filter.notIn.includes(status)) return false;
  return true;
}

// The audit_runs row the heartbeat writes to. `writes` keeps every write that
// landed: `update` lands whatever the status, `updateMany` only when its status
// filter matches, as Postgres would apply them.
const runRow = { status: "RUNNING", writes: [] as UpdateData[] };

function dataOfCall(index: number): UpdateData {
  const data = runRow.writes[index];
  if (!data) throw new Error(`No heartbeat write #${index}`);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  runRow.status = "RUNNING";
  runRow.writes = [];
  mockAuditRunUpdate.mockImplementation(async ({ data }: UpdateArgs) => {
    runRow.writes.push(data);
    return {};
  });
  mockAuditRunUpdateMany.mockImplementation(async ({ where, data }: UpdateArgs) => {
    if (!statusMatches(where.status, runRow.status)) return { count: 0 };
    runRow.writes.push(data);
    return { count: 1 };
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("startAuditRunHeartbeat", () => {
  it("seeds BOTH updatedAt and lastProgressAt at start", async () => {
    const handle = await startAuditRunHeartbeat("run-1", {
      intervalMs: 1000,
      getProgress: () => 0,
    });

    const seed = dataOfCall(0);
    expect(seed.updatedAt).toBeInstanceOf(Date);
    expect(seed.lastProgressAt).toBeInstanceOf(Date);

    handle.stop();
  });

  it("advances lastProgressAt on a tick where getProgress increased", async () => {
    let progress = 0;
    const handle = await startAuditRunHeartbeat("run-1", {
      intervalMs: 1000,
      getProgress: () => progress,
    });

    progress = 1; // a domain completed
    await vi.advanceTimersByTimeAsync(1000);

    const tick = dataOfCall(1);
    expect(tick.updatedAt).toBeInstanceOf(Date);
    expect(tick.lastProgressAt).toBeInstanceOf(Date);

    handle.stop();
  });

  it("leaves lastProgressAt untouched on a flat tick but still advances updatedAt", async () => {
    const handle = await startAuditRunHeartbeat("run-1", {
      intervalMs: 1000,
      getProgress: () => 0, // never rises = wedged
    });

    await vi.advanceTimersByTimeAsync(1000);

    const tick = dataOfCall(1);
    expect(tick.updatedAt).toBeInstanceOf(Date);
    expect(tick.lastProgressAt).toBeUndefined();

    handle.stop();
  });

  it("only advances lastProgressAt again once progress rises further", async () => {
    let progress = 0;
    const handle = await startAuditRunHeartbeat("run-1", {
      intervalMs: 1000,
      getProgress: () => progress,
    });

    progress = 2;
    await vi.advanceTimersByTimeAsync(1000); // tick 1: rose → both
    await vi.advanceTimersByTimeAsync(1000); // tick 2: flat → updatedAt only
    progress = 3;
    await vi.advanceTimersByTimeAsync(1000); // tick 3: rose → both

    expect(dataOfCall(1).lastProgressAt).toBeInstanceOf(Date);
    expect(dataOfCall(2).lastProgressAt).toBeUndefined();
    expect(dataOfCall(3).lastProgressAt).toBeInstanceOf(Date);

    handle.stop();
  });

  it("treats every tick as progress when getProgress is absent (legacy behavior)", async () => {
    const handle = await startAuditRunHeartbeat("run-1", { intervalMs: 1000 });

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);

    expect(dataOfCall(1).lastProgressAt).toBeInstanceOf(Date);
    expect(dataOfCall(2).lastProgressAt).toBeInstanceOf(Date);

    handle.stop();
  });

  it("stop() halts further ticks", async () => {
    const handle = await startAuditRunHeartbeat("run-1", { intervalMs: 1000 });
    const writesAfterSeed = runRow.writes.length;

    handle.stop();
    await vi.advanceTimersByTimeAsync(5000);

    expect(runRow.writes.length).toBe(writesAfterSeed);
  });

  // A canceled run is terminal: the heartbeat must not keep touching its row.
  it("writes nothing on a run that turned CANCELED mid-phase", async () => {
    const handle = await startAuditRunHeartbeat("run-1", { intervalMs: 1000 });
    expect(runRow.writes).toHaveLength(1); // the seed, while the run is active

    runRow.status = "CANCELED";
    await vi.advanceTimersByTimeAsync(3000);

    expect(runRow.writes).toHaveLength(1);
    expect(mockAuditRunUpdate).not.toHaveBeenCalled();
    await expect(mockAuditRunUpdateMany.mock.results.at(-1)?.value).resolves.toEqual({
      count: 0,
    });

    handle.stop();
  });

  it("writes nothing on a run that turned FAILED mid-phase", async () => {
    const handle = await startAuditRunHeartbeat("run-1", { intervalMs: 1000 });

    runRow.status = "FAILED";
    await vi.advanceTimersByTimeAsync(3000);

    expect(runRow.writes).toHaveLength(1);

    handle.stop();
  });

  // A single-domain re-audit and a refinement re-run re-score a COMPLETED run.
  // Its clock must keep moving, or the clone sweep reads the project as idle
  // and deletes the checkout under the running call.
  it("keeps both clocks moving on a COMPLETED run that is being re-scored", async () => {
    runRow.status = "COMPLETED";

    const handle = await startAuditRunHeartbeat("run-1", { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(2000);

    expect(runRow.writes).toHaveLength(3); // the seed + two ticks
    expect(dataOfCall(0).updatedAt).toBeInstanceOf(Date);
    expect(dataOfCall(2).updatedAt).toBeInstanceOf(Date);

    handle.stop();
  });

  it("does not seed the clocks of a run that is already CANCELED", async () => {
    runRow.status = "CANCELED";

    const handle = await startAuditRunHeartbeat("run-1", { intervalMs: 1000 });

    expect(runRow.writes).toHaveLength(0);
    expect(mockAuditRunUpdate).not.toHaveBeenCalled();

    handle.stop();
  });
});

describe("withAuditRunHeartbeat", () => {
  it("runs the operation and tears the ticker down afterward", async () => {
    let progress = 0;
    const opResult = await withAuditRunHeartbeat(
      "run-1",
      async () => {
        progress = 1;
        return "ok";
      },
      { intervalMs: 1000, getProgress: () => progress }
    );

    expect(opResult).toBe("ok");

    const writesAfterOp = runRow.writes.length;
    await vi.advanceTimersByTimeAsync(5000);
    // No more ticks after the operation resolved → interval cleared.
    expect(runRow.writes.length).toBe(writesAfterOp);
  });

  it("tears the ticker down even when the operation throws", async () => {
    await expect(
      withAuditRunHeartbeat(
        "run-1",
        async () => {
          throw new Error("boom");
        },
        { intervalMs: 1000 }
      )
    ).rejects.toThrow("boom");

    const writes = runRow.writes.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(runRow.writes.length).toBe(writes);
  });
});
