import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockApiUsageCreate = vi.hoisted(() => vi.fn());
const mockPushToUsageDlq = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    apiUsage: {
      create: (...a: unknown[]) => mockApiUsageCreate(...a),
    },
  },
}));

vi.mock("@/lib/usage/dlq", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage/dlq")>()),
  pushToUsageDlq: (...a: unknown[]) => mockPushToUsageDlq(...a),
}));

const mockEstimateCost = vi.hoisted(() => ({ throwFor: null as string | null }));

vi.mock("@/lib/usage/pricing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/usage/pricing")>();
  return {
    ...actual,
    estimateCost: (model: string, ...rest: number[]) => {
      if (mockEstimateCost.throwFor === model) {
        throw new Error(`no price for ${model}`);
      }
      return actual.estimateCost(model, ...rest);
    },
  };
});

import { Prisma } from "@/generated/prisma";
import { recordUsage } from "@/lib/usage/record";
import { FALLBACK_MODEL, estimateCost } from "@/lib/usage/pricing";
import { log } from "@/lib/logger";

describe("recordUsage", () => {
  beforeEach(() => {
    mockApiUsageCreate.mockReset();
    mockPushToUsageDlq.mockReset();
    mockPushToUsageDlq.mockResolvedValue(undefined);
    mockEstimateCost.throwFor = null;
    vi.clearAllMocks();
  });

  it("creates a usage row with computed cost", async () => {
    mockApiUsageCreate.mockResolvedValue({ id: "u1" });
    await recordUsage({
      userId: "user-1",
      projectId: "p1",
      model: "claude-sonnet-4-20250514",
      kind: "AUDIT",
      inputTokens: 60_000,
      outputTokens: 6_000,
    });
    expect(mockApiUsageCreate).toHaveBeenCalledTimes(1);
    const args = mockApiUsageCreate.mock.calls[0][0];
    expect(args.data.userId).toBe("user-1");
    expect(args.data.projectId).toBe("p1");
    expect(args.data.kind).toBe("AUDIT");
    expect(Number(args.data.costUsd.toString())).toBeCloseTo(0.27, 4);
  });

  it("persists cache tokens and includes them in computed cost", async () => {
    mockApiUsageCreate.mockResolvedValue({ id: "u1" });
    await recordUsage({
      userId: "user-1",
      model: "claude-sonnet-4-20250514",
      kind: "AUDIT",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreationTokens: 1_000_000,
    });

    const args = mockApiUsageCreate.mock.calls[0][0];
    expect(args.data.cacheReadTokens).toBe(1_000_000);
    expect(args.data.cacheCreationTokens).toBe(1_000_000);
    expect(args.data.costUsd.toString()).toBe("22.05");
  });

  it("never throws when prisma.create fails", async () => {
    mockApiUsageCreate.mockRejectedValue(new Error("DB down"));
    await expect(
      recordUsage({
        userId: "user-1",
        model: "claude-sonnet-4-20250514",
        kind: "AUDIT",
        inputTokens: 100,
        outputTokens: 100,
      })
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith("usage_write_failure", expect.any(Object));
    expect(mockPushToUsageDlq).toHaveBeenCalledTimes(1);
  });

  it("accepts REFINEMENT_REVIEWER usage kind", async () => {
    mockApiUsageCreate.mockResolvedValue({ id: "u2" });
    await recordUsage({
      userId: "user-1",
      auditRunId: "run-1",
      model: "claude-sonnet-4-6",
      kind: "REFINEMENT_REVIEWER",
      inputTokens: 500,
      outputTokens: 100,
    });

    const args = mockApiUsageCreate.mock.calls[0][0];
    expect(args.data.kind).toBe("REFINEMENT_REVIEWER");
    expect(args.data.auditRunId).toBe("run-1");
  });

  it("persists metadata for RECONCILE_RESCAN usage", async () => {
    mockApiUsageCreate.mockResolvedValue({ id: "u3" });
    await recordUsage({
      userId: "user-1",
      auditRunId: "run-2",
      model: "claude-sonnet-4-6",
      kind: "RECONCILE_RESCAN",
      inputTokens: 400,
      outputTokens: 50,
      metadata: {
        trigger: "reconcile",
        batch: 0,
        findingCount: 3,
      },
    });

    const args = mockApiUsageCreate.mock.calls[0][0];
    expect(args.data.kind).toBe("RECONCILE_RESCAN");
    expect(args.data.metadata).toEqual({
      trigger: "reconcile",
      batch: 0,
      findingCount: 3,
    });
  });

  it("leaves metadata nullish when omitted for PHASE_DETECT", async () => {
    mockApiUsageCreate.mockResolvedValue({ id: "u4" });
    await recordUsage({
      userId: "user-1",
      projectId: "p2",
      model: "claude-sonnet-4-6",
      kind: "PHASE_DETECT",
      inputTokens: 250,
      outputTokens: 25,
    });

    const args = mockApiUsageCreate.mock.calls[0][0];
    expect(args.data.kind).toBe("PHASE_DETECT");
    expect(args.data.metadata).toBeUndefined();
  });

  it("writes an explicit id and createdAt, both set before the write", async () => {
    mockApiUsageCreate.mockResolvedValue({ id: "u5" });
    const before = Date.now();
    await recordUsage({
      userId: "user-1",
      model: "claude-sonnet-4-6",
      kind: "AUDIT",
      inputTokens: 10,
      outputTokens: 5,
    });
    const after = Date.now();

    const { data } = mockApiUsageCreate.mock.calls[0][0];
    expect(typeof data.id).toBe("string");
    expect(data.id).toMatch(/^c[a-z0-9]{24}$/);
    expect(data.createdAt).toBeInstanceOf(Date);
    expect(data.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(data.createdAt.getTime()).toBeLessThanOrEqual(after);
  });

  it("gives every row its own id", async () => {
    mockApiUsageCreate.mockResolvedValue({});
    const params = {
      userId: "user-1",
      model: "claude-sonnet-4-6",
      kind: "AUDIT" as const,
      inputTokens: 1,
      outputTokens: 1,
    };
    await recordUsage(params);
    await recordUsage(params);

    const [first, second] = mockApiUsageCreate.mock.calls.map((call) => call[0].data.id);
    expect(first).not.toBe(second);
  });

  it("parks the full row with the same id, createdAt and attempts 0 when the DB throws", async () => {
    mockApiUsageCreate.mockRejectedValue(new Error("DB down"));
    await recordUsage({
      userId: "user-1",
      projectId: "p1",
      auditRunId: "run-1",
      auditResultId: "res-1",
      model: "claude-sonnet-4-6",
      kind: "AUDIT",
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      costUsdOverride: 0.012345,
      metadata: { domain: "SECURITY" },
    });

    const { data } = mockApiUsageCreate.mock.calls[0][0];
    expect(mockPushToUsageDlq).toHaveBeenCalledTimes(1);
    expect(mockPushToUsageDlq.mock.calls[0][0]).toEqual({
      id: data.id,
      createdAt: data.createdAt.toISOString(),
      attempts: 0,
      userId: "user-1",
      projectId: "p1",
      auditRunId: "run-1",
      auditResultId: "res-1",
      model: "claude-sonnet-4-6",
      kind: "AUDIT",
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      costUsd: "0.012345",
      metadata: { domain: "SECURITY" },
    });
  });

  it("logs the full row when it parks it", async () => {
    mockApiUsageCreate.mockRejectedValue(new Error("DB down"));
    await recordUsage({
      userId: "user-1",
      projectId: "p1",
      auditRunId: "run-1",
      model: "claude-sonnet-4-6",
      kind: "AUDIT",
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      costUsdOverride: 0.5,
    });

    const { data } = mockApiUsageCreate.mock.calls[0][0];
    expect(log.warn).toHaveBeenCalledWith(
      "usage_write_failure",
      expect.objectContaining({
        id: data.id,
        userId: "user-1",
        projectId: "p1",
        auditRunId: "run-1",
        kind: "AUDIT",
        model: "claude-sonnet-4-6",
        input: 100,
        output: 50,
        cacheRead: 7,
        cacheCreation: 3,
        cost: "0.5",
        createdAt: data.createdAt.toISOString(),
      })
    );
  });

  describe("an invalid price falls back to the conservative price", () => {
    const tokens = {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 30,
      cacheCreationTokens: 40,
    };
    const conservative = () =>
      estimateCost(FALLBACK_MODEL, 1_000, 200, 30, 40).toString();

    async function recordWithOverride(costUsdOverride: Prisma.Decimal | number) {
      await expect(
        recordUsage({
          userId: "user-1",
          projectId: "p1",
          model: "openrouter/some-model",
          kind: "AUDIT",
          ...tokens,
          costUsdOverride,
          metadata: { domain: "SECURITY" },
        })
      ).resolves.toBeUndefined();
    }

    function expectFallbackRow(model = "openrouter/some-model") {
      expect(mockApiUsageCreate).toHaveBeenCalledTimes(1);
      const { data } = mockApiUsageCreate.mock.calls[0][0];
      expect(data.costUsd.toString()).toBe(conservative());
      expect(data.metadata).toEqual({ domain: "SECURITY", pricingFallback: true });
      expect(log.warn).toHaveBeenCalledWith(
        "usage_pricing_fallback",
        expect.objectContaining({ model, kind: "AUDIT", reason: expect.any(String) })
      );
    }

    beforeEach(() => {
      mockApiUsageCreate.mockResolvedValue({});
    });

    it("NaN override", async () => {
      await recordWithOverride(Number.NaN);
      expectFallbackRow();
    });

    it("Infinity override", async () => {
      await recordWithOverride(Number.POSITIVE_INFINITY);
      expectFallbackRow();
    });

    it("negative override", async () => {
      await recordWithOverride(-0.25);
      expectFallbackRow();
    });

    it("NaN Decimal override", async () => {
      await recordWithOverride(new Prisma.Decimal(Number.NaN));
      expectFallbackRow();
    });

    it("estimateCost that throws", async () => {
      mockEstimateCost.throwFor = "claude-sonnet-4-6";
      await expect(
        recordUsage({
          userId: "user-1",
          projectId: "p1",
          model: "claude-sonnet-4-6",
          kind: "AUDIT",
          ...tokens,
          metadata: { domain: "SECURITY" },
        })
      ).resolves.toBeUndefined();
      expectFallbackRow("claude-sonnet-4-6");
    });

    it("a model with no price and no override", async () => {
      await expect(
        recordUsage({
          userId: "user-1",
          projectId: "p1",
          model: "openrouter/some-model",
          kind: "AUDIT",
          ...tokens,
          metadata: { domain: "SECURITY" },
        })
      ).resolves.toBeUndefined();
      expectFallbackRow();
    });

    it("keeps a priced model with no override as it is", async () => {
      await recordUsage({
        userId: "user-1",
        projectId: "p1",
        model: "claude-sonnet-4-6",
        kind: "AUDIT",
        ...tokens,
        metadata: { domain: "SECURITY" },
      });
      const { data } = mockApiUsageCreate.mock.calls[0][0];
      expect(data.costUsd.toString()).toBe(
        estimateCost("claude-sonnet-4-6", 1_000, 200, 30, 40).toString()
      );
      expect(data.metadata).toEqual({ domain: "SECURITY" });
      expect(log.warn).not.toHaveBeenCalledWith("usage_pricing_fallback", expect.anything());
    });

    it("keeps a zero override (BYOK) as it is", async () => {
      await recordWithOverride(0);
      const { data } = mockApiUsageCreate.mock.calls[0][0];
      expect(data.costUsd.toString()).toBe("0");
      expect(data.metadata).toEqual({ domain: "SECURITY" });
      expect(log.warn).not.toHaveBeenCalledWith("usage_pricing_fallback", expect.anything());
    });

    it("parks the fallback row when the DB also throws", async () => {
      mockApiUsageCreate.mockReset();
      mockApiUsageCreate.mockRejectedValue(new Error("DB down"));
      await recordWithOverride(Number.NaN);
      expect(mockPushToUsageDlq).toHaveBeenCalledWith(
        expect.objectContaining({
          costUsd: conservative(),
          metadata: { domain: "SECURITY", pricingFallback: true },
        })
      );
    });
  });

  it("persists a caller's pricingFallback flag as it is", async () => {
    mockApiUsageCreate.mockResolvedValue({});
    await recordUsage({
      userId: "user-1",
      model: "claude-sonnet-4-6",
      kind: "REFINEMENT_REVIEWER",
      inputTokens: 10,
      outputTokens: 10,
      costUsdOverride: 1.5,
      metadata: { pricingFallback: true, batch: 2 },
    });

    const { data } = mockApiUsageCreate.mock.calls[0][0];
    expect(data.metadata).toEqual({ pricingFallback: true, batch: 2 });
    expect(data.costUsd.toString()).toBe("1.5");
  });
});
