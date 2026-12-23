import { Prisma } from "@/generated/prisma";
import {
  assertWithinCap,
  getCurrentCycleStart,
} from "@/lib/usage/enforce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findUnique: (...args: unknown[]) => mockProjectFindUnique(...args) },
    apiUsage: { aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args) },
  },
}));

const projectCreatedAt = new Date("2026-01-15T00:00:00.000Z");

function mockProjectCap(cap: string) {
  mockProjectFindUnique.mockResolvedValue({
    createdAt: projectCreatedAt,
    monthlyUsdCap: new Prisma.Decimal(cap),
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
}

function mockCurrentSpend(costUsd: string) {
  mockApiUsageAggregate.mockResolvedValue({
    _sum: { costUsd: new Prisma.Decimal(costUsd) },
  });
}

describe("business rule: 30-day cap cycle and boundaries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-20T12:00:00.000Z"));
    mockProjectFindUnique.mockReset();
    mockApiUsageAggregate.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts 30-day cycles at project creation", () => {
    expect(getCurrentCycleStart(projectCreatedAt).toISOString()).toBe(
      "2026-02-14T00:00:00.000Z"
    );
  });

  it("allows a run when projected spend is under the cap", async () => {
    mockProjectCap("10");
    mockCurrentSpend("7.00");

    const result = await assertWithinCap({
      projectId: "project-1",
      estimatedCost: new Prisma.Decimal("2.99"),
    });

    expect(result.ok).toBe(true);
    expect(mockApiUsageAggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: { gte: new Date("2026-02-14T00:00:00.000Z") },
        }),
      })
    );
  });

  it("allows a run when projected spend equals the cap", async () => {
    mockProjectCap("10");
    mockCurrentSpend("8");

    const result = await assertWithinCap({
      projectId: "project-1",
      estimatedCost: new Prisma.Decimal("2"),
    });

    expect(result.ok).toBe(true);
  });

  it("rejects a run only when projected spend exceeds the cap", async () => {
    mockProjectCap("10");
    mockCurrentSpend("9.50");

    const result = await assertWithinCap({
      projectId: "project-1",
      estimatedCost: new Prisma.Decimal("0.51"),
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "CAP_EXCEEDED",
      projected: new Prisma.Decimal("10.01"),
      effectiveCap: new Prisma.Decimal("10"),
    });
  });
});
