import { describe, expect, it } from "vitest";

import type { AuditDomain } from "@/generated/prisma";
import {
  buildAuditPhasePlan,
  parseAuditPhasePlan,
  planLiveAuditProgress,
} from "@/lib/audit/live-audit-progress";

// The phases the detector stored for a real run (2026-11-25, Claude CLI).
const DETECTED: AuditDomain[][] = [
  ["ARCHITECTURE"],
  ["SECURITY", "CODE_QUALITY", "PERFORMANCE"],
  ["DATA_MANAGEMENT", "BUSINESS_RULES", "ERROR_HANDLING", "INTEGRATIONS", "DEPENDENCIES"],
  ["SCALABILITY", "LOGGING", "TESTING", "DEVOPS"],
  ["API_DOCUMENTATION", "ACCESSIBILITY"],
  ["SYSTEM_GUIDE"],
];
const ALL: AuditDomain[] = DETECTED.flat();

describe("buildAuditPhasePlan", () => {
  it("keeps only the domains the run has a prompt for", () => {
    const plan = buildAuditPhasePlan(
      DETECTED,
      ALL.filter((domain) => domain !== "LOGGING")
    );

    expect(plan[3]).toEqual(["SCALABILITY", "TESTING", "DEVOPS"]);
    expect(plan.flat()).not.toContain("LOGGING");
  });

  it("keeps an emptied phase, so the plan stays aligned with currentPhase", () => {
    const plan = buildAuditPhasePlan(
      DETECTED,
      ALL.filter((domain) => domain !== "ARCHITECTURE")
    );

    expect(plan).toHaveLength(DETECTED.length);
    expect(plan[0]).toEqual([]);
    expect(plan[1]).toEqual(DETECTED[1]);
  });
});

describe("parseAuditPhasePlan", () => {
  it("reads a stored plan", () => {
    expect(parseAuditPhasePlan(DETECTED)).toEqual(DETECTED);
  });

  it("reads no plan from a run that has none or from a malformed value", () => {
    for (const value of [null, undefined, {}, [["NOT_A_DOMAIN"]], "ARCHITECTURE"]) {
      expect(parseAuditPhasePlan(value)).toBeNull();
    }
  });
});

describe("planLiveAuditProgress", () => {
  it("names the first unfinished domain of the current phase on a serial engine", () => {
    const progress = planLiveAuditProgress({
      phases: DETECTED,
      currentPhase: 4,
      serial: true,
      finishedDomains: ALL.slice(0, 12),
    });

    expect(progress.order).toEqual(ALL);
    expect(progress.inFlightDomains).toEqual(["DEVOPS"]);
  });

  it("names every unfinished domain of the current phase on a parallel engine", () => {
    const progress = planLiveAuditProgress({
      phases: DETECTED,
      currentPhase: 4,
      serial: false,
      finishedDomains: ALL.slice(0, 10),
    });

    expect(progress.inFlightDomains).toEqual(["LOGGING", "TESTING", "DEVOPS"]);
  });

  it("names no domain when the current phase is unknown or out of range", () => {
    for (const currentPhase of [null, 0, 7]) {
      const progress = planLiveAuditProgress({
        phases: DETECTED,
        currentPhase,
        serial: true,
        finishedDomains: [],
      });

      expect(progress.inFlightDomains).toEqual([]);
      expect(progress.order).toEqual(ALL);
    }
  });

  it("names no domain when every domain of the current phase has finished", () => {
    const progress = planLiveAuditProgress({
      phases: DETECTED,
      currentPhase: 4,
      serial: false,
      finishedDomains: ALL.slice(0, 13),
    });

    expect(progress.inFlightDomains).toEqual([]);
  });

  it("lists a domain the plan names twice once", () => {
    const progress = planLiveAuditProgress({
      phases: [["ARCHITECTURE"], ["ARCHITECTURE", "SECURITY"]],
      currentPhase: 2,
      serial: false,
      finishedDomains: [],
    });

    expect(progress.order).toEqual(["ARCHITECTURE", "SECURITY"]);
    expect(progress.inFlightDomains).toEqual(["ARCHITECTURE", "SECURITY"]);
  });
});
