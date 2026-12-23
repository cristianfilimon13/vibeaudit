import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockDrainUsageDlq = vi.hoisted(() => vi.fn());
vi.mock("@/lib/usage/dlq", () => ({
  drainUsageDlq: (...a: unknown[]) => mockDrainUsageDlq(...a),
}));

import { runRetentionSweeps, registerTechnicalSweep } from "@/lib/retention";

beforeEach(() => {
  mockDrainUsageDlq.mockReset();
  mockDrainUsageDlq.mockResolvedValue({ drained: 4, failed: 0 });
});

describe("runRetentionSweeps", () => {
  it("drains the usage DLQ, returning counts", async () => {
    const result = await runRetentionSweeps();

    expect(result).toEqual({
      technical: 0,
      usageDlqDrained: 4,
    });
    expect(mockDrainUsageDlq).toHaveBeenCalledTimes(1);
  });

  it("isolates a failing sweep — it counts as 0 and the tick still resolves", async () => {
    mockDrainUsageDlq.mockRejectedValue(new Error("boom"));

    const result = await runRetentionSweeps();

    // usageDlq swallowed to 0; runRetentionSweeps does not reject.
    expect(result.usageDlqDrained).toBe(0);
    expect(mockDrainUsageDlq).toHaveBeenCalled();
  });

  it("runs registered technical sweeps and sums their counts", async () => {
    const techA = vi.fn().mockResolvedValue(5);
    const techB = vi.fn().mockResolvedValue(7);
    registerTechnicalSweep(techA);
    registerTechnicalSweep(techB);

    const result = await runRetentionSweeps();

    expect(result.technical).toBe(12);
    expect(techA).toHaveBeenCalled();
    expect(techB).toHaveBeenCalled();
  });

  it("does not let a throwing technical sweep abort the rest", async () => {
    registerTechnicalSweep(vi.fn().mockRejectedValue(new Error("tech boom")));
    const healthy = vi.fn().mockResolvedValue(1);
    registerTechnicalSweep(healthy);

    const result = await runRetentionSweeps();

    // The throwing one contributes 0; the healthy one still runs.
    expect(healthy).toHaveBeenCalled();
    expect(result.usageDlqDrained).toBe(4);
  });
});
