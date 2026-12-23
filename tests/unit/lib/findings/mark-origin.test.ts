import { describe, expect, it } from "vitest";
import { visibleMarkOrigin } from "@/lib/findings/mark-origin";

const origin = {
  id: "previous-finding",
  title: "Missing audit logs",
  status: "ACCEPTED_RISK",
  acceptedRiskId: "risk-1",
  auditResult: { createdAt: new Date("2026-11-25T00:00:00.000Z") },
} as const;

const finding = {
  status: "ACCEPTED_RISK",
  acceptedRiskId: "risk-1",
  markMovedFrom: origin,
} as const;

describe("visibleMarkOrigin", () => {
  it("returns the accepted risk origin with the result date serialized", () => {
    expect(visibleMarkOrigin(finding)).toEqual({
      id: origin.id,
      title: origin.title,
      status: "ACCEPTED_RISK",
      resultCreatedAt: "2026-11-25T00:00:00.000Z",
    });
  });

  it("checks only the status for a false positive", () => {
    expect(visibleMarkOrigin({
      status: "FALSE_POSITIVE",
      acceptedRiskId: null,
      markMovedFrom: { ...origin, status: "FALSE_POSITIVE" },
    })).toEqual({
      id: origin.id,
      title: origin.title,
      status: "FALSE_POSITIVE",
      resultCreatedAt: "2026-11-25T00:00:00.000Z",
    });
  });

  it("returns null when the origin is missing", () => {
    expect(visibleMarkOrigin({ ...finding, markMovedFrom: null })).toBeNull();
  });

  it("returns null when the origin has a different status", () => {
    expect(visibleMarkOrigin({ ...finding, status: "FALSE_POSITIVE" })).toBeNull();
  });

  it.each(["OPEN", "RESOLVED", "FIXED"] as const)("returns null for matching %s statuses", (status) => {
    expect(visibleMarkOrigin({
      status,
      acceptedRiskId: null,
      markMovedFrom: { ...origin, status, acceptedRiskId: null },
    })).toBeNull();
  });

  it("returns null when the accepted risk has changed", () => {
    expect(visibleMarkOrigin({ ...finding, acceptedRiskId: "risk-2" })).toBeNull();
  });
});
