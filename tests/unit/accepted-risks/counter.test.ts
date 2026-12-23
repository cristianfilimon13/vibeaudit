import { describe, expect, it, vi } from "vitest";
import { allocateArSeq } from "@/lib/accepted-risks/counter";
import type { Prisma } from "@/generated/prisma";

// allocateArSeq runs two possible raw statements: an atomic UPDATE … RETURNING on
// the counter row, and (only if no row exists) an INSERT … ON CONFLICT DO UPDATE.
// We mock tx.$queryRaw to assert which path runs and what seq comes back. Only a
// live Postgres can exercise the real row-lock concurrency.

function makeTx(queryRaw: ReturnType<typeof vi.fn>): Prisma.TransactionClient {
  return { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;
}

describe("allocateArSeq", () => {
  it("returns the seq from the UPDATE … RETURNING when the counter row exists", async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ arSeq: 7 }]);
    const tx = makeTx(queryRaw);

    const seq = await allocateArSeq("proj-1", tx);

    expect(seq).toBe(7);
    // Only the UPDATE ran — no defensive INSERT needed.
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("falls back to the defensive INSERT … ON CONFLICT when no counter row exists", async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([]) // UPDATE matched nothing
      .mockResolvedValueOnce([{ arSeq: 1 }]); // INSERT returned seq 1
    const tx = makeTx(queryRaw);

    const seq = await allocateArSeq("proj-1", tx);

    expect(seq).toBe(1);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("returns the incremented seq when the INSERT hits ON CONFLICT (concurrent create)", async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([]) // UPDATE matched nothing
      .mockResolvedValueOnce([{ arSeq: 4 }]); // ON CONFLICT DO UPDATE returned 4
    const tx = makeTx(queryRaw);

    const seq = await allocateArSeq("proj-1", tx);

    expect(seq).toBe(4);
  });
});
