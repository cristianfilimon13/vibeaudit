import { describe, expect, it } from "vitest";

import type { AuditDomain } from "@/generated/prisma";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import {
  isFailedDomainResult,
  publicFailureReason,
  publicReportText,
} from "@/lib/audit/domain-failure";
import {
  frozenOverallGrade,
  isEvaluatedResult,
  newestResultPerDomain,
  runCoverage,
  type CoverageResult,
} from "@/lib/audit/run-coverage";

const FINISHED_AT = new Date("2026-12-16T10:00:00.000Z");

function result(domain: AuditDomain, overrides: Partial<CoverageResult> = {}): CoverageResult {
  return {
    id: `result-${domain}`,
    createdAt: FINISHED_AT,
    grade: null,
    gradeRefined: "A",
    findingsCompleteAt: FINISHED_AT,
    auditPrompt: { domain },
    ...overrides,
  };
}

const FAILED = { grade: null, gradeRefined: null, findingsCompleteAt: null };

describe("isEvaluatedResult", () => {
  it.each([
    ["a certified success with zero findings", null, "A", FINISHED_AT, true],
    ["a raw grade without the completion mark (older runs)", "B", null, null, true],
    ["a raw and a refined grade", "D", "B", FINISHED_AT, true],
    ["a failed domain", null, null, null, false],
    ["a failed domain graded on static findings alone", null, "D", null, false],
    ["a certified result with no grade yet", null, null, FINISHED_AT, false],
  ])("%s", (_label, grade, gradeRefined, findingsCompleteAt, expected) => {
    expect(isEvaluatedResult({ grade, gradeRefined, findingsCompleteAt })).toBe(expected);
  });
});

describe("newestResultPerDomain", () => {
  it("keeps the newest result of each domain, in the input order", () => {
    const older = result("SECURITY", { id: "z", createdAt: new Date("2026-12-16T08:00:00.000Z") });
    const testing = result("TESTING");
    const newer = result("SECURITY", { id: "a", createdAt: new Date("2026-12-16T09:00:00.000Z") });

    expect(newestResultPerDomain([older, testing, newer])).toEqual([testing, newer]);
    expect(newestResultPerDomain([newer, testing, older])).toEqual([newer, testing]);
  });

  it("takes the greater id when two results have the same date", () => {
    const first = result("SECURITY", { id: "result-1" });
    const second = result("SECURITY", { id: "result-2" });

    expect(newestResultPerDomain([first, second])).toEqual([second]);
    expect(newestResultPerDomain([second, first])).toEqual([second]);
  });
});

describe("runCoverage", () => {
  it("is complete when every domain of the plan is evaluated", () => {
    expect(
      runCoverage([["SECURITY"], ["TESTING"]], [result("TESTING"), result("SECURITY")]),
    ).toEqual({ basis: "plan", planned: 2, evaluated: 2, notEvaluated: [], complete: true });
  });

  it("evaluates a certified success with zero findings whose report quotes the failure text", () => {
    const quoting = {
      ...result("DEVOPS"),
      markdownRaw: "# DEVOPS Audit Failed\n\nError: is the text that the runner writes.",
    };

    expect(runCoverage([["DEVOPS"]], [quoting]).complete).toBe(true);
    expect(publicFailureReason(quoting)).toBeNull();
  });

  it("reads a refined grade with no raw grade and no completion mark as FAILED", () => {
    const coverage = runCoverage(
      [["SECURITY", "DEVOPS"]],
      [result("SECURITY"), result("DEVOPS", { ...FAILED, gradeRefined: "D" })],
    );

    expect(coverage).toEqual({
      basis: "plan",
      planned: 2,
      evaluated: 1,
      notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
      complete: false,
    });
  });

  it("reads a planned domain with no result as MISSING, in plan order", () => {
    const coverage = runCoverage(
      [["TESTING", "DEVOPS"], ["SECURITY"]],
      [result("DEVOPS", FAILED)],
    );

    expect(coverage).toMatchObject({ planned: 3, evaluated: 0, complete: false });
    expect(coverage.notEvaluated).toEqual([
      { domain: "TESTING", outcome: "MISSING" },
      { domain: "DEVOPS", outcome: "FAILED" },
      { domain: "SECURITY", outcome: "MISSING" },
    ]);
  });

  it.each(["PENDING", "RUNNING", "REFINING", "AWAITING_CHECKLIST_APPROVAL"] as const)(
    "a planned domain with no result is pending, not missing, on a %s run",
    (status) => {
      const results = [result("SECURITY"), result("DEVOPS", FAILED)];

      expect(runCoverage([["SECURITY", "DEVOPS"], ["TESTING"]], results, status)).toEqual({
        basis: "plan",
        planned: 3,
        evaluated: 1,
        notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
        complete: false,
      });
    },
  );

  it.each(["COMPLETED", "FAILED", "CANCELED"] as const)(
    "a planned domain with no result is missing on a %s run",
    (status) => {
      expect(
        runCoverage([["SECURITY"], ["TESTING"]], [result("SECURITY")], status).notEvaluated,
      ).toEqual([{ domain: "TESTING", outcome: "MISSING" }]);
    },
  );

  it("is not complete while a planned domain is pending and nothing failed", () => {
    expect(
      runCoverage([["SECURITY"], ["TESTING"]], [result("SECURITY")], "RUNNING"),
    ).toMatchObject({ planned: 2, evaluated: 1, notEvaluated: [], complete: false });
  });

  it("an empty phase and a repeated domain add no domain", () => {
    expect(runCoverage([[], ["SECURITY"], ["SECURITY"]], [result("SECURITY")])).toMatchObject({
      planned: 1,
      complete: true,
    });
  });

  it("adds the domains outside the plan at the end, in domain order", () => {
    const coverage = runCoverage(
      [["DEVOPS"]],
      [result("LOGGING", FAILED), result("SECURITY", FAILED), result("DEVOPS", FAILED)],
    );

    expect(coverage).toMatchObject({ basis: "plan", planned: 3 });
    expect(coverage.notEvaluated.map(({ domain }) => domain)).toEqual([
      "DEVOPS",
      "SECURITY",
      "LOGGING",
    ]);
  });

  it.each([null, undefined, {}, "SECURITY", [["NOT_A_DOMAIN"]]])(
    "without a valid plan (%j), uses the domains of the results",
    (phasePlan) => {
      expect(runCoverage(phasePlan, [result("TESTING"), result("SECURITY")])).toEqual({
        basis: "rows",
        planned: 2,
        evaluated: 2,
        notEvaluated: [],
        complete: true,
      });
      expect(runCoverage(phasePlan, [result("TESTING", FAILED)])).toMatchObject({
        basis: "rows",
        notEvaluated: [{ domain: "TESTING", outcome: "FAILED" }],
        complete: false,
      });
    },
  );

  it("counts a domain with two live results once, by the newest", () => {
    const older = result("SECURITY", { id: "old", createdAt: new Date("2026-12-16T08:00:00.000Z") });
    const newer = result("SECURITY", { id: "new", ...FAILED });

    expect(runCoverage([["SECURITY"]], [newer, older])).toMatchObject({
      planned: 1,
      evaluated: 0,
      notEvaluated: [{ domain: "SECURITY", outcome: "FAILED" }],
    });
    expect(
      runCoverage([["SECURITY"]], [{ ...newer, createdAt: older.createdAt, id: "a" }, older]),
    ).toMatchObject({ planned: 1, evaluated: 1, complete: true });
  });

  it.each([[null], [[]], [[[]]]])("is not complete for a run with no domain (plan %j)", (phasePlan) => {
    expect(runCoverage(phasePlan, [])).toMatchObject({
      planned: 0,
      evaluated: 0,
      notEvaluated: [],
      complete: false,
    });
  });
});

describe("frozenOverallGrade", () => {
  const complete: RunCoverage = {
    basis: "plan",
    planned: 1,
    evaluated: 1,
    notEvaluated: [],
    complete: true,
  };

  it("gives the refined grade, else the raw one, on a complete run", () => {
    expect(frozenOverallGrade({ status: "COMPLETED", overallGrade: "D", overallGradeRefined: "B" }, complete)).toBe("B");
    expect(frozenOverallGrade({ status: "COMPLETED", overallGrade: "D", overallGradeRefined: null }, complete)).toBe("D");
    expect(
      frozenOverallGrade({ status: "COMPLETED", overallGrade: null, overallGradeRefined: null }, complete),
    ).toBeNull();
  });

  it("gives no grade on a partial run, also when one is stored", () => {
    expect(
      frozenOverallGrade(
        { status: "COMPLETED", overallGrade: "D", overallGradeRefined: "B" },
        { ...complete, complete: false },
      ),
    ).toBeNull();
  });

  it.each(["CANCELED", "FAILED", "RUNNING"] as const)(
    "gives no grade on a %s run whose every domain was audited",
    (status) => {
      expect(
        frozenOverallGrade({ status, overallGrade: "D", overallGradeRefined: "B" }, complete),
      ).toBeNull();
    },
  );
});

describe("publicFailureReason", () => {
  const failed = {
    grade: null,
    findingsCompleteAt: null,
    markdownRaw:
      "# DEVOPS Audit Failed\n\nError: Domain audit failed. The details are in the server log (run run-1).",
    auditPrompt: { domain: "DEVOPS" },
  };

  it("gives the public text after the failure header", () => {
    expect(isFailedDomainResult(failed)).toBe(true);
    expect(publicFailureReason(failed)).toBe(
      "Domain audit failed. The details are in the server log (run run-1).",
    );
  });

  // Older runs stored the message of the caught error under the same header.
  it.each([
    ["a server path", "ENOENT: no such file, open '/srv/private/clones/demo/index.ts'"],
    ["a provider body", '401 {"error":{"message":"invalid key sk-test-legacy"}}'],
    [
      "public text with a raw tail",
      "Domain audit failed. The details are in the server log (run run-1).\n/srv/private/demo",
    ],
    [
      "a raw reference",
      "Domain audit failed. The details are in the server log (run /srv/private/demo).",
    ],
  ])("gives null for an older row that holds %s", (_what, reason) => {
    const legacy = { ...failed, markdownRaw: `# DEVOPS Audit Failed\n\nError: ${reason}` };

    expect(isFailedDomainResult(legacy)).toBe(true);
    expect(publicFailureReason(legacy)).toBeNull();
    expect(publicReportText(legacy, legacy.markdownRaw)).toBe(
      "# DEVOPS Audit Failed\n\nError: The audit of this domain did not finish.",
    );
  });

  it("keeps the report text of a domain that did not fail", () => {
    const report = { ...failed, findingsCompleteAt: FINISHED_AT, markdownRaw: "# Report" };

    expect(publicReportText(report, "# Refined report")).toBe("# Refined report");
  });

  it("gives null when the result is not a failure placeholder", () => {
    expect(publicFailureReason({ ...failed, markdownRaw: "# Report" })).toBeNull();
    expect(publicFailureReason({ ...failed, findingsCompleteAt: FINISHED_AT })).toBeNull();
    expect(publicFailureReason({ ...failed, auditPrompt: { domain: "TESTING" } })).toBeNull();
  });
});
