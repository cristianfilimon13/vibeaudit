import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockValidateEnv = vi.hoisted(() => vi.fn());

vi.mock("@/lib/env", () => ({ validateEnv: mockValidateEnv }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    apiUsage: {
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
    },
  },
}));

import { Prisma } from "@/generated/prisma";
import {
  getCurrentCycleStart,
  getCurrentCycleEnd,
  computeEffectiveCap,
  assertWithinCap,
  estimateDomainMatchOverhead,
  estimateJobCost,
} from "@/lib/usage/enforce";

const CYCLE_MS = 30 * 24 * 60 * 60 * 1_000;

describe("getCurrentCycleStart / End", () => {
  it("cycle 0 at project creation time", () => {
    const created = new Date("2026-01-31T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(created);
    expect(getCurrentCycleStart(created).toISOString()).toBe(created.toISOString());
    expect(getCurrentCycleEnd(created).getTime()).toBe(
      created.getTime() + CYCLE_MS
    );
    vi.useRealTimers();
  });

  it("second cycle begins 30 days after creation (not Feb 31)", () => {
    const created = new Date("2026-01-31T00:00:00Z");
    const now = new Date(created.getTime() + 30 * 24 * 3600 * 1000 + 60_000);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const cycleStart = getCurrentCycleStart(created);
    // Exactly created + 30d = 2026-03-02T00:00:00Z
    expect(cycleStart.toISOString()).toBe("2026-03-02T00:00:00.000Z");
    vi.useRealTimers();
  });
});

describe("computeEffectiveCap", () => {
  it("returns null (unlimited) when monthlyUsdCap is null", () => {
    const cap = computeEffectiveCap({
      monthlyUsdCap: null,
      capOverrideUsd: new Prisma.Decimal(10),
      capOverrideExpiresAt: new Date(Date.now() + 3600_000),
    });
    expect(cap).toBeNull();
  });

  it("adds active override to base cap", () => {
    const cap = computeEffectiveCap({
      monthlyUsdCap: new Prisma.Decimal(20),
      capOverrideUsd: new Prisma.Decimal(10),
      capOverrideExpiresAt: new Date(Date.now() + 3600_000),
    });
    expect(Number(cap!.toString())).toBe(30);
  });

  it("ignores expired override", () => {
    const cap = computeEffectiveCap({
      monthlyUsdCap: new Prisma.Decimal(20),
      capOverrideUsd: new Prisma.Decimal(10),
      capOverrideExpiresAt: new Date(Date.now() - 3600_000),
    });
    expect(Number(cap!.toString())).toBe(20);
  });

  it("returns base cap when no override", () => {
    const cap = computeEffectiveCap({
      monthlyUsdCap: new Prisma.Decimal(15),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    expect(Number(cap!.toString())).toBe(15);
  });
});

describe("assertWithinCap", () => {
  beforeEach(() => {
    mockProjectFindUnique.mockReset();
    mockApiUsageAggregate.mockReset();
  });

  it("returns ok when cap is null (unlimited)", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: null,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal(1000) },
    });
    const res = await assertWithinCap({
      projectId: "p1",
      estimatedCost: new Prisma.Decimal(5),
    });
    expect(res.ok).toBe(true);
  });

  it("returns ok when current+estimated ≤ cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal(20),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal(10) },
    });
    const res = await assertWithinCap({
      projectId: "p1",
      estimatedCost: new Prisma.Decimal(5),
    });
    expect(res.ok).toBe(true);
  });

  it("returns refusal when projected > cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal(20),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal(18) },
    });
    const res = await assertWithinCap({
      projectId: "p1",
      estimatedCost: new Prisma.Decimal(5),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(Number(res.projected.toString())).toBe(23);
      expect(res.reason).toBe("CAP_EXCEEDED");
      expect(res.cycleEnd).toBeInstanceOf(Date);
    }
  });

  // atWarningThreshold flags a within-budget run whose current
  // spend has already reached 80% of the cap (the observability warn the runner
  // consumes). Threshold is on currentSpend, not the projection.
  it("sets atWarningThreshold when current spend ≥ 80% of cap (still ok)", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal(20),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    // 16 / 20 = 0.80 exactly; projected 16 + 1 = 17 ≤ 20 → still ok.
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal(16) },
    });
    const res = await assertWithinCap({
      projectId: "p1",
      estimatedCost: new Prisma.Decimal(1),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.atWarningThreshold).toBe(true);
  });

  it("does not set atWarningThreshold below 80% of cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal(20),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal(10) },
    });
    const res = await assertWithinCap({
      projectId: "p1",
      estimatedCost: new Prisma.Decimal(1),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.atWarningThreshold).toBe(false);
  });

  it("leaves atWarningThreshold unset for an uncapped project", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: null,
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockApiUsageAggregate.mockResolvedValue({
      _sum: { costUsd: new Prisma.Decimal(1000) },
    });
    const res = await assertWithinCap({
      projectId: "p1",
      estimatedCost: new Prisma.Decimal(5),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.effectiveCap).toBeNull();
      expect(res.atWarningThreshold).toBeUndefined();
    }
  });
});

describe("estimateJobCost", () => {
  it("AUDIT_FULL scales with domainCount", () => {
    const cost1 = estimateJobCost("AUDIT_FULL", { domainCount: 1 });
    const cost13 = estimateJobCost("AUDIT_FULL", { domainCount: 13 });
    // Should scale linearly
    expect(Number(cost13.toFixed(4))).toBeCloseTo(
      Number(cost1.toFixed(4)) * 13,
      2
    );
  });

  it("AUDIT_SINGLE is non-zero and positive", () => {
    const cost = estimateJobCost("AUDIT_SINGLE");
    expect(cost.greaterThan(0)).toBe(true);
  });

  it("PROMPT_GEN_ONE is smaller than AUDIT_SINGLE", () => {
    expect(
      estimateJobCost("PROMPT_GEN_ONE").lessThan(estimateJobCost("AUDIT_SINGLE"))
    ).toBe(true);
  });
});

describe("estimateDomainMatchOverhead", () => {
  it.each([
    [true, "0.17"],
    [false, "0"],
  ])("estimates the configured matching budget with matching enabled=%s", (enabled, cost) => {
    mockValidateEnv.mockReturnValue({
      AUDIT_DOMAIN_MATCH_ENABLED: enabled,
      AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.17,
    });

    expect(estimateDomainMatchOverhead().toString()).toBe(cost);
  });
});
