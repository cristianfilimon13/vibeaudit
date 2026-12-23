// @vitest-environment node
/**
 * Exemptions at run time: item deviations
 * (NOT_APPLICABLE, CHECK_REMOVED live / expired, disabled) and element
 * accepted risks (active, expired, soft-deleted).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findMany: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: { acceptedRiskElement: { findMany: mocks.findMany } },
}));

import {
  applyExemptions,
  itemDisposition,
  loadElementExemptions,
  type DeviationRow,
} from "@/lib/checklist/run/exemptions";
import type { CheckEvidenceEntry } from "@/lib/checklist/types";

const NOW = new Date("2026-09-30T12:00:00Z");
const PAST = new Date("2026-09-01T00:00:00Z");
const FUTURE = new Date("2026-12-01T00:00:00Z");

function deviation(kind: DeviationRow["kind"], expiresAt: Date | null, itemId = "item-1"): DeviationRow {
  return { itemId, kind, expiresAt, createdAt: PAST };
}

function entry(elementKey: string, verdict: CheckEvidenceEntry["verdict"]): CheckEvidenceEntry {
  return { elementKey, filePath: "a.ts", lineNumber: 1, snippet: "x", verdict, exempt: false };
}

beforeEach(() => {
  mocks.findMany.mockReset();
});

describe("itemDisposition", () => {
  const item = { id: "item-1", enabled: true };

  it("runs an item without deviations", () => {
    expect(itemDisposition(item, [], NOW)).toBe("run");
  });

  it("NOT_APPLICABLE never expires", () => {
    expect(itemDisposition(item, [deviation("NOT_APPLICABLE", PAST)], NOW)).toBe("not_applicable");
  });

  it("CHECK_REMOVED live → skipped, expired → runs with reconfirm", () => {
    expect(itemDisposition(item, [deviation("CHECK_REMOVED", FUTURE)], NOW)).toBe("skipped");
    expect(itemDisposition(item, [deviation("CHECK_REMOVED", null)], NOW)).toBe("skipped");
    expect(itemDisposition(item, [deviation("CHECK_REMOVED", PAST)], NOW)).toBe("run_reconfirm");
  });

  it("a disabled item without a deviation is skipped", () => {
    expect(itemDisposition({ id: "item-1", enabled: false }, [], NOW)).toBe("skipped");
  });

  it("ignores deviations of other items and SEVERITY_CHANGED", () => {
    expect(itemDisposition(item, [deviation("NOT_APPLICABLE", null, "item-2")], NOW)).toBe("run");
    expect(itemDisposition(item, [deviation("SEVERITY_CHANGED", null)], NOW)).toBe("run");
  });
});

describe("applyExemptions", () => {
  it("an active accepted risk exempts the failed element", () => {
    const [out] = applyExemptions(
      [entry("k1", "FAIL")],
      new Map([["k1", { acceptedRiskId: "ar-1", expiresAt: FUTURE }]]),
      { now: NOW, reconfirm: false }
    );
    expect(out).toMatchObject({ exempt: true, acceptedRiskId: "ar-1" });
    expect(out.exemptionExpired).toBeUndefined();
  });

  it("an accepted risk without expiry stays active", () => {
    const [out] = applyExemptions([entry("k1", "FAIL")], new Map([["k1", { acceptedRiskId: "ar-1", expiresAt: null }]]), {
      now: NOW,
      reconfirm: false,
    });
    expect(out.exempt).toBe(true);
  });

  it("an expired accepted risk leaves the element failing with exemptionExpired", () => {
    const [out] = applyExemptions([entry("k1", "FAIL")], new Map([["k1", { acceptedRiskId: "ar-1", expiresAt: PAST }]]), {
      now: NOW,
      reconfirm: false,
    });
    expect(out).toMatchObject({ exempt: false, exemptionExpired: true });
    expect(out.acceptedRiskId).toBeUndefined();
  });

  it("never exempts a passing element, and flags reconfirm on every entry", () => {
    const out = applyExemptions(
      [entry("k1", "PASS"), entry("k2", "FAIL")],
      new Map([["k1", { acceptedRiskId: "ar-1", expiresAt: null }]]),
      { now: NOW, reconfirm: true }
    );
    expect(out[0]).toMatchObject({ exempt: false, reconfirm: true });
    expect(out[1]).toMatchObject({ exempt: false, reconfirm: true });
  });
});

describe("loadElementExemptions", () => {
  it("indexes live accepted risks by checkKey → elementKey, with a take", async () => {
    mocks.findMany.mockResolvedValue([
      { checkKey: "SEC-1", elementKey: "e1", acceptedRisk: { id: "ar-1", expiresAt: null } },
      { checkKey: "SEC-1", elementKey: "e2", acceptedRisk: { id: "ar-2", expiresAt: PAST } },
    ]);
    const index = await loadElementExemptions("p1", ["SEC-1"]);
    expect(index.get("SEC-1")?.get("e2")).toEqual({ acceptedRiskId: "ar-2", expiresAt: PAST });
    const args = mocks.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ projectId: "p1", checkKey: { in: ["SEC-1"] }, acceptedRisk: { deletedAt: null } });
    expect(args.take).toBeGreaterThan(0);
  });

  it("skips the query without check keys", async () => {
    await loadElementExemptions("p1", []);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});
