import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

import {
  getCurrentCycleStart,
  getCurrentCycleEnd,
} from "@/lib/usage/enforce";

describe("cap window — 30-day cycles anchored to project.createdAt", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("anchors the cycle start to createdAt + whole 30-day cycles, not the 1st of the month", () => {
    // Project created 2025-03-15; now 2025-04-20 → 36 days elapsed → 1 full
    // cycle → start = 2025-03-15 + 30 days = 2025-04-14 (NOT 2025-04-01).
    vi.setSystemTime(new Date("2025-04-20T00:00:00.000Z"));
    const start = getCurrentCycleStart(new Date("2025-03-15T00:00:00.000Z"));
    expect(start.toISOString()).toBe("2025-04-14T00:00:00.000Z");
  });

  it("returns the creation instant during the first 30 days", () => {
    vi.setSystemTime(new Date("2025-03-20T00:00:00.000Z"));
    const created = new Date("2025-03-15T00:00:00.000Z");
    expect(getCurrentCycleStart(created).toISOString()).toBe(created.toISOString());
  });

  it("cycle end is exactly 30 days after cycle start", () => {
    vi.setSystemTime(new Date("2025-04-20T00:00:00.000Z"));
    const created = new Date("2025-03-15T00:00:00.000Z");
    const start = getCurrentCycleStart(created);
    const end = getCurrentCycleEnd(created);
    expect(end.getTime() - start.getTime()).toBe(30 * 24 * 60 * 60 * 1_000);
    expect(end.toISOString()).toBe("2025-05-14T00:00:00.000Z");
  });
});
