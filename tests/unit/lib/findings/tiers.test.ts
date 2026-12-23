import { describe, expect, it } from "vitest";

import {
  groupIntoTiers,
  isNewFinding,
  resolvedFixedTag,
  tierOf,
  type FindingTier,
} from "@/lib/findings/tiers";

const statuses = [
  "OPEN",
  "RESOLVED",
  "FIXED",
  "ACCEPTED_RISK",
  "FALSE_POSITIVE",
] as const;

const lineageStatuses = [null, "NEW", "CARRIED_OVER", "RESOLVED"] as const;

function expectedTier(
  status: (typeof statuses)[number],
  lineageStatus: (typeof lineageStatuses)[number]
): FindingTier {
  if (lineageStatus === "RESOLVED") {
    return "resolved";
  }

  if (status === "FIXED") {
    return "resolved";
  }

  if (status === "ACCEPTED_RISK") {
    return "accepted";
  }

  if (status === "FALSE_POSITIVE") {
    return "falsePositive";
  }

  return "active";
}

function expectedTag(
  status: (typeof statuses)[number],
  lineageStatus: (typeof lineageStatuses)[number]
): "Resolved" | "Fixed" | null {
  if (lineageStatus === "RESOLVED") {
    return "Resolved";
  }

  if (status === "FIXED") {
    return "Fixed";
  }

  return null;
}

describe("finding tiers", () => {
  it.each(
    statuses.flatMap((status) =>
      lineageStatuses.map((lineageStatus) => ({ status, lineageStatus }))
    )
  )(
    "tiers status=$status lineageStatus=$lineageStatus by precedence",
    ({ status, lineageStatus }) => {
      expect(tierOf({ status, lineageStatus })).toBe(
        expectedTier(status, lineageStatus)
      );
      expect(resolvedFixedTag({ status, lineageStatus })).toBe(
        expectedTag(status, lineageStatus)
      );
      expect(isNewFinding({ status, lineageStatus })).toBe(
        lineageStatus === "NEW"
      );
    }
  );

  it("gives lineage RESOLVED precedence over accepted risk", () => {
    expect(tierOf({ status: "ACCEPTED_RISK", lineageStatus: "RESOLVED" })).toBe(
      "resolved"
    );
    expect(
      resolvedFixedTag({ status: "ACCEPTED_RISK", lineageStatus: "RESOLVED" })
    ).toBe("Resolved");
  });

  it("tags lineage-resolved fixed findings as Resolved", () => {
    expect(resolvedFixedTag({ status: "FIXED", lineageStatus: "RESOLVED" })).toBe(
      "Resolved"
    );
  });

  it("tags carried-over fixed findings as Fixed", () => {
    expect(
      resolvedFixedTag({ status: "FIXED", lineageStatus: "CARRIED_OVER" })
    ).toBe("Fixed");
  });

  it("takes a false positive out of the active tier", () => {
    expect(tierOf({ status: "FALSE_POSITIVE", lineageStatus: null })).toBe(
      "falsePositive"
    );
  });

  it("keeps unconfirmed RESOLVED status active", () => {
    expect(tierOf({ status: "RESOLVED", lineageStatus: "CARRIED_OVER" })).toBe(
      "active"
    );
  });

  it("partitions findings into stable tier groups without re-sorting", () => {
    const findings = [
      { id: "active-1", status: "OPEN", lineageStatus: "NEW" },
      { id: "accepted-1", status: "ACCEPTED_RISK", lineageStatus: null },
      { id: "resolved-1", status: "OPEN", lineageStatus: "RESOLVED" },
      { id: "active-2", status: "RESOLVED", lineageStatus: null },
      { id: "accepted-2", status: "ACCEPTED_RISK", lineageStatus: "NEW" },
      { id: "resolved-2", status: "FIXED", lineageStatus: "CARRIED_OVER" },
      { id: "false-positive-1", status: "FALSE_POSITIVE", lineageStatus: "NEW" },
    ];

    expect(groupIntoTiers(findings)).toEqual({
      active: [findings[0], findings[3]],
      accepted: [findings[1], findings[4]],
      falsePositive: [findings[6]],
      resolved: [findings[2], findings[5]],
    });
  });
});
