import { Prisma } from "@/generated/prisma";

export class ReviewerBudget {
  private readonly limit: Prisma.Decimal;
  private spent: Prisma.Decimal;

  constructor(limitUsd: number, spentUsd = 0) {
    this.limit = new Prisma.Decimal(limitUsd);
    this.spent = new Prisma.Decimal(spentUsd);
  }

  claim(amount: Prisma.Decimal | number) {
    const next = this.spent.plus(amount);
    if (next.greaterThan(this.limit)) {
      return false;
    }
    this.spent = next;
    return true;
  }

  total() {
    return this.spent;
  }

  limitUsd() {
    return this.limit;
  }

  /**
   * True once spent reaches `thresholdFraction` of the limit
   * (default 80%). The reviewer rule uses this to emit a single "budget
   * approaching limit" warn before the budget is fully exhausted, so a
   * truncated refinement is foreseeable rather than silent. A zero/negative
   * limit is treated as already at-limit.
   */
  isNearLimit(thresholdFraction = 0.8): boolean {
    if (this.limit.lessThanOrEqualTo(0)) return true;
    return this.spent.greaterThanOrEqualTo(this.limit.times(thresholdFraction));
  }
}

/**
 * Bounds the number of model calls one quality phase makes in a run, on every
 * engine. A USD budget gates only the instance key; this cap also gates a CLI
 * or BYOK run, whose calls cost the instance nothing but still hold the worker.
 */
export class CallCap {
  private readonly maxCalls: number;
  private calls = 0;

  constructor(maxCalls: number) {
    this.maxCalls = maxCalls;
  }

  /** Takes one call from the cap. False once the cap is reached. */
  claim(): boolean {
    if (this.calls >= this.maxCalls) {
      return false;
    }
    this.calls += 1;
    return true;
  }

  used(): number {
    return this.calls;
  }
}
