import { describe, it, expect } from "vitest";

import { Prisma } from "@/generated/prisma";
import { ReviewerBudget } from "@/lib/audit/refinement/reviewer/budget";

// ReviewerBudget is the source of truth for the reviewer spend
// soft-cap. These tests lock the claim accounting and the `isNearLimit` 80%
// threshold semantics the reviewer rule's warn/diagnostic logic sits on top of.
describe("ReviewerBudget", () => {
  describe("claim()", () => {
    it("admits a claim that stays within the limit and deducts it", () => {
      const budget = new ReviewerBudget(1.0);
      expect(budget.claim(0.4)).toBe(true);
      expect(budget.total().toNumber()).toBe(0.4);
    });

    it("admits a claim that lands exactly on the limit (boundary is inclusive)", () => {
      const budget = new ReviewerBudget(1.0);
      // 1.0 is not GREATER THAN 1.0, so it must be admitted.
      expect(budget.claim(1.0)).toBe(true);
      expect(budget.total().toNumber()).toBe(1.0);
    });

    it("rejects a claim that would exceed the limit and does NOT deduct it", () => {
      const budget = new ReviewerBudget(1.0, 0.9);
      expect(budget.claim(0.2)).toBe(false);
      // Spend stays at the pre-claim value — a rejected claim is a no-op.
      expect(budget.total().toNumber()).toBe(0.9);
    });

    it("accepts a Prisma.Decimal amount as well as a number", () => {
      const budget = new ReviewerBudget(1.0);
      expect(budget.claim(new Prisma.Decimal("0.5"))).toBe(true);
      expect(budget.total().toNumber()).toBe(0.5);
    });

    it("honors the initial spent passed to the constructor (resumed budget)", () => {
      const budget = new ReviewerBudget(1.0, 0.95);
      expect(budget.total().toNumber()).toBe(0.95);
      // Only 0.05 of headroom remains.
      expect(budget.claim(0.05)).toBe(true);
      expect(budget.claim(0.01)).toBe(false);
    });
  });

  describe("isNearLimit()", () => {
    it("is false below the default 80% threshold", () => {
      const budget = new ReviewerBudget(1.0, 0.79);
      expect(budget.isNearLimit()).toBe(false);
    });

    it("is true exactly at the default 80% threshold (inclusive)", () => {
      const budget = new ReviewerBudget(1.0, 0.8);
      expect(budget.isNearLimit()).toBe(true);
    });

    it("is true above the default 80% threshold", () => {
      const budget = new ReviewerBudget(1.0, 0.95);
      expect(budget.isNearLimit()).toBe(true);
    });

    it("respects a custom threshold fraction", () => {
      const budget = new ReviewerBudget(1.0, 0.5);
      expect(budget.isNearLimit(0.8)).toBe(false);
      expect(budget.isNearLimit(0.5)).toBe(true);
      expect(budget.isNearLimit(0.4)).toBe(true);
    });

    it("treats a zero limit as already at-limit (avoids divide-by-zero open tab)", () => {
      const budget = new ReviewerBudget(0);
      expect(budget.isNearLimit()).toBe(true);
    });

    it("treats a negative limit as already at-limit", () => {
      const budget = new ReviewerBudget(-1);
      expect(budget.isNearLimit()).toBe(true);
    });
  });

  describe("accessors", () => {
    it("limitUsd() returns the configured limit", () => {
      const budget = new ReviewerBudget(0.5);
      expect(budget.limitUsd().toNumber()).toBe(0.5);
    });

    it("total() starts at 0 when no initial spend is given", () => {
      const budget = new ReviewerBudget(0.5);
      expect(budget.total().toNumber()).toBe(0);
    });
  });
});
