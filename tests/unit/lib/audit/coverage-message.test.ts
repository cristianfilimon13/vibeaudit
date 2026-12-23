import { describe, expect, it } from "vitest";

import type { AuditDomain } from "@/generated/prisma";
import { coverageMessage, notAuditedReason, type RunCoverage } from "@/lib/audit/coverage-message";

function partial(
  notEvaluated: [AuditDomain, "FAILED" | "MISSING"][],
  planned = 16,
): RunCoverage {
  return {
    basis: "plan",
    planned,
    evaluated: planned - notEvaluated.length,
    notEvaluated: notEvaluated.map(([domain, outcome]) => ({ domain, outcome })),
    complete: false,
  };
}

describe("coverageMessage", () => {
  it("says nothing when the coverage is complete", () => {
    expect(coverageMessage({ ...partial([]), complete: true })).toBeNull();
  });

  it.each<[string, [AuditDomain, "FAILED" | "MISSING"][], string]>([
    [
      "one failed domain",
      [["DEVOPS", "FAILED"]],
      "Partial audit · 15 of 16 domains audited. DevOps failed.",
    ],
    [
      "one domain with no result",
      [["DEVOPS", "MISSING"]],
      "Partial audit · 15 of 16 domains audited. DevOps has no result.",
    ],
    [
      "two failed domains",
      [["DEVOPS", "FAILED"], ["TESTING", "FAILED"]],
      "Partial audit · 14 of 16 domains audited. DevOps and Testing failed.",
    ],
    [
      "two domains with no result",
      [["DEVOPS", "MISSING"], ["TESTING", "MISSING"]],
      "Partial audit · 14 of 16 domains audited. DevOps and Testing have no result.",
    ],
    [
      "three failed domains",
      [["DEVOPS", "FAILED"], ["TESTING", "FAILED"], ["API_DOCUMENTATION", "FAILED"]],
      "Partial audit · 13 of 16 domains audited. DevOps, Testing and API Docs failed.",
    ],
    [
      "both kinds, the failed ones first",
      [["LOGGING", "MISSING"], ["DEVOPS", "FAILED"]],
      "Partial audit · 14 of 16 domains audited. DevOps failed. Logging has no result.",
    ],
    [
      "three domains of both kinds",
      [["LOGGING", "MISSING"], ["DEVOPS", "FAILED"], ["TESTING", "MISSING"]],
      "Partial audit · 13 of 16 domains audited. DevOps failed. Logging and Testing have no result.",
    ],
    [
      "five domains: the first three by name, in the given order",
      [
        ["LOGGING", "MISSING"],
        ["DEVOPS", "FAILED"],
        ["TESTING", "FAILED"],
        ["SECURITY", "FAILED"],
        ["SCALABILITY", "MISSING"],
      ],
      "Partial audit · 11 of 16 domains audited. Logging, DevOps, Testing and 2 more were not audited.",
    ],
  ])("names %s", (_label, notEvaluated, message) => {
    expect(coverageMessage(partial(notEvaluated))).toBe(message);
  });

  it("names no domain for a run that has none", () => {
    expect(coverageMessage(partial([], 0))).toBe("Partial audit · 0 of 0 domains audited.");
  });
});

describe("notAuditedReason", () => {
  it("gives the public reason of a failed domain", () => {
    expect(notAuditedReason("FAILED", "The engine stopped.")).toBe("The engine stopped.");
  });

  it.each([null, ""])("says that the audit did not finish when the public reason is %j", (reason) => {
    expect(notAuditedReason("FAILED", reason)).toBe("The audit of this domain did not finish.");
  });

  it("says that a missing domain has no result", () => {
    expect(notAuditedReason("MISSING", null)).toBe("No result was recorded for this domain.");
  });
});
