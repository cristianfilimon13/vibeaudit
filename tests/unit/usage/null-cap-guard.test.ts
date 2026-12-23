import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findUnique: (...a: unknown[]) => mockProjectFindUnique(...a) },
    apiUsage: { aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a) },
  },
}));

import { Prisma } from "@/generated/prisma";
import { assertWithinCap, computeEffectiveCap } from "@/lib/usage/enforce";

// The runner emits `log.warn("[Usage] Running without a spend
// cap", ...)` for managed runs exactly when `computeEffectiveCap(project) ===
// null`. These tests lock that trigger predicate and the assertWithinCap
// contract the warn sits on top of (uncapped runs must still proceed).
describe("null-cap guard — uncapped detection", () => {
  describe("computeEffectiveCap → null is the warn trigger", () => {
    it("is null when monthlyUsdCap is null (uncapped)", () => {
      expect(
        computeEffectiveCap({
          monthlyUsdCap: null,
          capOverrideUsd: null,
          capOverrideExpiresAt: null,
        })
      ).toBeNull();
    });

    it("stays null with a null cap even if an override exists", () => {
      // An override only adds to a base cap; with no base, the project is still
      // uncapped and must still warn.
      expect(
        computeEffectiveCap({
          monthlyUsdCap: null,
          capOverrideUsd: new Prisma.Decimal(10),
          capOverrideExpiresAt: new Date(Date.now() + 3_600_000),
        })
      ).toBeNull();
    });

    it("is non-null when a cap is set (no warn)", () => {
      expect(
        computeEffectiveCap({
          monthlyUsdCap: new Prisma.Decimal(10),
          capOverrideUsd: null,
          capOverrideExpiresAt: null,
        })
      ).not.toBeNull();
    });
  });

  describe("assertWithinCap lets uncapped runs proceed", () => {
    beforeEach(() => {
      mockProjectFindUnique.mockReset();
      mockApiUsageAggregate.mockReset();
    });

    it("returns ok:true with effectiveCap:null when uncapped", async () => {
      mockProjectFindUnique.mockResolvedValue({
        createdAt: new Date(),
        monthlyUsdCap: null,
        capOverrideUsd: null,
        capOverrideExpiresAt: null,
      });
      mockApiUsageAggregate.mockResolvedValue({
        _sum: { costUsd: new Prisma.Decimal(9999) },
      });

      const res = await assertWithinCap({
        projectId: "p1",
        estimatedCost: new Prisma.Decimal(5),
      });

      expect(res.ok).toBe(true);
      expect(res.effectiveCap).toBeNull();
    });
  });
});
