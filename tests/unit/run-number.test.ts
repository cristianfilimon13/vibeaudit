import { describe, expect, it, vi } from "vitest";
import { allocateRunNumber } from "@/lib/audit/run-number";
import type { Prisma } from "@/generated/prisma";

// allocateRunNumber mirrors allocateArSeq: an atomic UPDATE … RETURNING on
// the shared per-project counter row, falling back to an INSERT … ON CONFLICT DO
// UPDATE only when no counter row exists yet. We mock tx.$queryRaw to assert which
// path runs and what number comes back. Real row-lock concurrency (distinct numbers
// under concurrent creates) and backfill idempotency are not covered here: the row
// lock is what serializes concurrent allocations, not application logic, so only a
// live Postgres can exercise it.

function makeTx(queryRaw: ReturnType<typeof vi.fn>): Prisma.TransactionClient {
  return { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;
}

describe("allocateRunNumber", () => {
  it("returns the number from the UPDATE … RETURNING when the counter row exists", async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ runNumber: 12 }]);
    const tx = makeTx(queryRaw);

    const n = await allocateRunNumber("proj-1", tx);

    expect(n).toBe(12);
    // Only the UPDATE ran — no defensive INSERT needed.
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("falls back to the defensive INSERT … ON CONFLICT when no counter row exists", async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([]) // UPDATE matched nothing
      .mockResolvedValueOnce([{ runNumber: 1 }]); // INSERT returned 1
    const tx = makeTx(queryRaw);

    const n = await allocateRunNumber("proj-1", tx);

    expect(n).toBe(1);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("returns the incremented number when the INSERT hits ON CONFLICT (concurrent create)", async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([]) // UPDATE matched nothing
      .mockResolvedValueOnce([{ runNumber: 5 }]); // ON CONFLICT DO UPDATE returned 5
    const tx = makeTx(queryRaw);

    const n = await allocateRunNumber("proj-1", tx);

    expect(n).toBe(5);
  });
});
