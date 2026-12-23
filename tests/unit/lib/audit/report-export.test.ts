import { unzipSync, strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";

import {
  buildDomainReportZip,
  compileRunExport,
  countExportSeverities,
  type CompileRunExportRun,
} from "@/lib/audit/report-render";
import { aggregateCounts, severityOrder } from "@/lib/findings/grade";

const baseFinding = {
  status: "OPEN",
  lineageStatus: "NEW",
  description: "Stored description",
  filePath: "src/app.ts",
  lineNumber: 10,
  codeSnippet: "const value = true;",
  suggestion: "Keep the fix small.",
};

const COMPLETED_AT = new Date("2026-05-27T10:00:00.000Z");

function storedResult(id: string) {
  return {
    id,
    createdAt: COMPLETED_AT,
    findingsCompleteAt: COMPLETED_AT,
    markdownRaw: "report",
  };
}

function runFixture(overrides: Partial<CompileRunExportRun> = {}): CompileRunExportRun {
  return {
    previousRunId: "previous-run",
    completedAt: COMPLETED_AT,
    phasePlan: [["ARCHITECTURE"], ["SECURITY"]],
    refinementRun: { status: "COMPLETED" },
    results: [
      {
        ...storedResult("result-architecture"),
        auditPrompt: { domain: "ARCHITECTURE", name: "Architecture" },
        grade: "D",
        gradeRefined: "C",
        summary: "Architecture summary.",
        findings: [
          {
            ...baseFinding,
            id: "hidden-arch",
            findingRef: "A-02",
            severity: "HIGH",
            title: "Hidden architecture finding",
            visibleInReport: false,
          },
          {
            ...baseFinding,
            id: "visible-arch",
            findingRef: "A-01",
            severity: "LOW",
            title: "Visible architecture finding",
            visibleInReport: true,
          },
        ],
      },
      {
        ...storedResult("result-security"),
        auditPrompt: { domain: "SECURITY", name: "Security" },
        grade: "E",
        gradeRefined: "C",
        summary: "Security summary.",
        findings: [
          {
            ...baseFinding,
            id: "visible-security",
            findingRef: "S-01",
            severity: "CRITICAL",
            title: "Visible security finding",
            visibleInReport: true,
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("compileRunExport", () => {
  it("compiles one report per domain result in stable domain order", () => {
    const reports = compileRunExport(runFixture());

    expect(reports.map((report) => report.domain)).toEqual(["SECURITY", "ARCHITECTURE"]);
    expect(reports[0].markdown).toContain("# Security Audit Report");
    expect(reports[1].markdown).toContain("# Architecture Audit Report");
  });

  it("derives the live grade from visible grade-bearing findings for refined runs", () => {
    const reports = compileRunExport(runFixture(), { domain: "ARCHITECTURE" });

    expect(reports).toHaveLength(1);
    // Only the visible LOW finding is grade-bearing → ceiling B; score follows
    // the live letter (gradeToScore("B") = 85), not the frozen gradeRefined C.
    expect(reports[0].grade).toBe("B");
    expect(reports[0].markdown).toContain("Grade: B (85/100)");
    expect(reports[0].markdown).toContain("Visible architecture finding");
    expect(reports[0].markdown).not.toContain("Hidden architecture finding");
  });

  it("recomputes the live grade as findings are verified to FIXED", () => {
    // Same fixture, but the visible CRITICAL in SECURITY is now FIXED → it drops
    // out of the grade-bearing set, so the domain falls to a clean A.
    const fixture = runFixture();
    fixture.results[1].findings[0].status = "FIXED";

    const reports = compileRunExport(fixture, { domain: "SECURITY" });

    expect(reports[0].grade).toBe("A");
    expect(reports[0].markdown).toContain("Grade: A (95/100)");
  });

  it("lists all findings when refinement failed, with the same live grade", () => {
    const reports = compileRunExport(
      runFixture({ refinementRun: { status: "FAILED" } }),
      { domain: "ARCHITECTURE" },
    );

    expect(reports[0].grade).toBe("B");
    expect(reports[0].markdown).toContain("Grade: B (85/100)");
    expect(reports[0].markdown).toContain("Visible architecture finding");
    expect(reports[0].markdown).toContain("Hidden architecture finding");
  });

  it("gives A/95 when refinement failed and the only finding is fixed, not the stored E", () => {
    const fixture = runFixture({ refinementRun: { status: "FAILED" } });
    fixture.results[1].gradeRefined = null;
    fixture.results[1].findings[0].status = "FIXED";

    const [report] = compileRunExport(fixture, { domain: "SECURITY" });

    expect(fixture.results[1].grade).toBe("E");
    expect(report.grade).toBe("A");
    expect(report.markdown).toContain("Grade: A (95/100)\nCleanup effort: XS\n");
    expect(report.markdown).toContain("Visible security finding [FIXED]");
  });

  it("returns exactly the selected domain", () => {
    const reports = compileRunExport(runFixture(), { domain: "SECURITY" });

    expect(reports.map((report) => report.domain)).toEqual(["SECURITY"]);
    expect(reports[0].markdown).toContain("Visible security finding");
  });
});

describe("compileRunExport on a partial run", () => {
  // The plan expects TESTING, which has no result. The audit of SECURITY failed:
  // only its static finding is left, and refinement graded it on that alone.
  function partialFixture(overrides: Partial<CompileRunExportRun> = {}): CompileRunExportRun {
    const fixture = runFixture({
      phasePlan: [["ARCHITECTURE"], ["TESTING", "SECURITY"]],
      ...overrides,
    });
    Object.assign(fixture.results[1], {
      grade: null,
      gradeRefined: "E",
      findingsCompleteAt: null,
      markdownRaw: "# SECURITY Audit Failed\n\nError: Domain audit failed. The details are in the server log (run run-1).",
      summary: null,
    });
    return fixture;
  }

  it("writes one report per domain of the run, with a grade only on the audited one", () => {
    const reports = compileRunExport(partialFixture());

    expect(reports.map(({ domain, grade }) => [domain, grade])).toEqual([
      ["SECURITY", null],
      ["ARCHITECTURE", "B"],
      ["TESTING", null],
    ]);
    for (const { markdown } of reports) {
      expect(markdown).toContain(
        "Run coverage: 1 of 3 domains audited. Not audited: TESTING, SECURITY.\n",
      );
    }
    expect(reports[0].markdown).toContain("Status: Not audited\nReason: Domain audit failed. The details are in the server log (run run-1).\n");
    expect(reports[0].markdown).toContain("Visible security finding");
    expect(reports[2].markdown).toContain(
      "Status: Not audited\nReason: No result was recorded for this domain.\n",
    );
  });

  it("keeps the domains that were not audited in a filtered export with no match", () => {
    const reports = compileRunExport(partialFixture(), { severities: ["MEDIUM"] });

    expect(reports.map((report) => report.domain)).toEqual(["SECURITY", "TESTING"]);
    expect(reports[0].markdown).not.toContain("Visible security finding");
  });

  it("gives a domain that was not audited no grade when refinement failed", () => {
    const [report] = compileRunExport(partialFixture({ refinementRun: { status: "FAILED" } }), {
      domain: "SECURITY",
    });

    expect(report.grade).toBeNull();
    expect(report.markdown).not.toContain("Grade");
  });

  it("returns no report for a domain that is not in the run", () => {
    expect(compileRunExport(partialFixture(), { domain: "LOGGING" })).toEqual([]);
  });

  it("uses the domains of the results when the run has no plan", () => {
    const complete = compileRunExport(runFixture({ phasePlan: null }));
    expect(complete.map((report) => report.domain)).toEqual(["SECURITY", "ARCHITECTURE"]);
    expect(complete[0].markdown).not.toContain("Run coverage");

    const [failed] = compileRunExport(partialFixture({ phasePlan: null }));
    expect(failed.markdown).toContain(
      "Run coverage: 1 of 2 domains audited. Not audited: SECURITY.\n",
    );
  });
});

describe("export with two live results of one domain", () => {
  // SECURITY has an older result with a CRITICAL and a newer clean one.
  function reauditedFixture(): CompileRunExportRun {
    const fixture = runFixture();
    fixture.results.push({
      ...storedResult("result-security-2"),
      createdAt: new Date("2026-05-28T10:00:00.000Z"),
      auditPrompt: { domain: "SECURITY", name: "Security" },
      grade: null,
      gradeRefined: "A",
      summary: null,
      findings: [],
    });
    return fixture;
  }

  it("exports the newest one, once", () => {
    const reports = compileRunExport(reauditedFixture());

    expect(reports.map(({ domain, grade }) => [domain, grade])).toEqual([
      ["SECURITY", "A"],
      ["ARCHITECTURE", "B"],
    ]);
    expect(reports[0].markdown).not.toContain("Visible security finding");
  });

  it("counts the newest one, so a severity with count 0 has no filtered export", () => {
    expect(countExportSeverities(reauditedFixture())).toMatchObject({ CRITICAL: 0, LOW: 1 });
    expect(compileRunExport(reauditedFixture(), { severities: ["CRITICAL"] })).toEqual([]);
  });
});

describe("compileRunExport with a severity filter", () => {
  function fixtureWithLowSecurityFinding(): CompileRunExportRun {
    const fixture = runFixture();
    fixture.results[1].findings.push({
      ...baseFinding,
      id: "low-security",
      findingRef: "S-02",
      severity: "LOW",
      title: "Low security finding",
      visibleInReport: true,
    });
    return fixture;
  }

  function gradeLine(markdown: string): string | undefined {
    return markdown.split("\n").find((line) => line.startsWith("Grade:"));
  }

  it("lists only the selected severities and says so in the report", () => {
    const [report] = compileRunExport(fixtureWithLowSecurityFinding(), {
      domain: "SECURITY",
      severities: ["CRITICAL"],
    });

    expect(report.markdown).toContain("Visible security finding");
    expect(report.markdown).not.toContain("Low security finding");
    expect(report.markdown).toContain(
      "> Filtered export: lists only CRITICAL findings. The grade and the severity counts cover the whole domain, not only this list.",
    );
  });

  it("keeps the grade and the severity counts of the whole domain", () => {
    const fixture = fixtureWithLowSecurityFinding();
    const [unfiltered] = compileRunExport(fixture, { domain: "SECURITY" });
    const [filtered] = compileRunExport(fixture, {
      domain: "SECURITY",
      severities: ["CRITICAL"],
    });

    expect(filtered.grade).toBe(unfiltered.grade);
    expect(gradeLine(filtered.markdown)).toBe(gradeLine(unfiltered.markdown));
    expect(filtered.markdown).toContain(
      "Active severity counts: CRITICAL: 1 | HIGH: 0 | MEDIUM: 0 | LOW: 1 | INFO: 0",
    );
  });

  it("drops a domain with no visible finding at the selected severities", () => {
    // ARCHITECTURE has a visible LOW and a hidden HIGH: the hidden one does not count.
    expect(
      compileRunExport(runFixture(), { severities: ["CRITICAL"] }).map((r) => r.domain),
    ).toEqual(["SECURITY"]);
    expect(compileRunExport(runFixture(), { severities: ["HIGH"] })).toEqual([]);
  });

  it("filters on the reviewed severity, the one the page shows", () => {
    // SECURITY's only finding: the auditor said CRITICAL, the reviewer LOW.
    const fixture = runFixture();
    fixture.results[1].findings[0].reviewedSeverity = "LOW";

    expect(compileRunExport(fixture, { severities: ["CRITICAL"] })).toEqual([]);
    const reports = compileRunExport(fixture, { severities: ["LOW"] });
    expect(reports.map((r) => r.domain).sort()).toEqual(["ARCHITECTURE", "SECURITY"]);
  });

  it("treats all five severities as no filter", () => {
    const fixture = fixtureWithLowSecurityFinding();

    expect(
      compileRunExport(fixture, { severities: ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] }),
    ).toEqual(compileRunExport(fixture));
  });
});

describe("compileRunExport: the reviewer's severity", () => {
  // SECURITY: S-01 the auditor called CRITICAL and the reviewer LOW, plus S-03 at HIGH.
  function fixtureWithReviewedSecurityFinding(): CompileRunExportRun {
    const fixture = runFixture();
    fixture.results[1].findings[0].reviewedSeverity = "LOW";
    fixture.results[1].findings.push({
      ...baseFinding,
      id: "high-security",
      findingRef: "S-03",
      severity: "HIGH",
      title: "High security finding",
      visibleInReport: true,
    });
    return fixture;
  }

  it("prints the reviewed severity, with the auditor's beside it", () => {
    const [report] = compileRunExport(fixtureWithReviewedSecurityFinding(), { domain: "SECURITY" });

    expect(report.markdown).toContain("Severity: LOW (auditor: CRITICAL)");
    expect(report.markdown).not.toContain("Severity: CRITICAL");
    expect(report.markdown).toContain("Severity: HIGH\n");
  });

  it("counts the active findings at the reviewed severity, like the grade", () => {
    const [report] = compileRunExport(fixtureWithReviewedSecurityFinding(), { domain: "SECURITY" });

    expect(report.markdown).toContain(
      "Active severity counts: CRITICAL: 0 | HIGH: 1 | MEDIUM: 0 | LOW: 1 | INFO: 0",
    );
  });

  it("orders the findings by the reviewed severity", () => {
    const [report] = compileRunExport(fixtureWithReviewedSecurityFinding(), { domain: "SECURITY" });

    expect(report.markdown.indexOf("### S-03")).toBeLessThan(report.markdown.indexOf("### S-01"));
  });

  it("prints no auditor note when the reviewer kept the severity", () => {
    const fixture = runFixture();
    fixture.results[1].findings[0].reviewedSeverity = "CRITICAL";

    const [report] = compileRunExport(fixture, { domain: "SECURITY" });

    expect(report.markdown).toContain("Severity: CRITICAL\n");
    expect(report.markdown).not.toContain("auditor:");
  });
});

describe("countExportSeverities", () => {
  it("counts the visible findings at the reviewed severity, the one the page shows", () => {
    // ARCHITECTURE: hidden HIGH + visible LOW. SECURITY: visible CRITICAL,
    // which the reviewer moved to LOW.
    const fixture = runFixture();
    fixture.results[1].findings[0].reviewedSeverity = "LOW";

    expect(countExportSeverities(fixture)).toEqual({
      CRITICAL: 0,
      HIGH: 0,
      MEDIUM: 0,
      LOW: 2,
      INFO: 0,
    });
  });

  it("matches the severity mix on a domain where every finding is open", () => {
    // The Accessibility run of 25 Nov 2026: H-02 is HIGH for the auditor and
    // MEDIUM for the reviewer. The mix shows High 1 / Medium 9 / Low 1.
    const open = (findingRef: string, severity: string, reviewedSeverity: string | null = null) => ({
      ...baseFinding,
      id: findingRef,
      findingRef,
      severity,
      reviewedSeverity,
      title: findingRef,
      visibleInReport: true,
    });
    const findings = [
      open("H-02", "HIGH", "MEDIUM"),
      open("H-04", "HIGH"),
      open("L-01", "LOW"),
      ...["M-01", "M-02", "M-03", "M-04", "M-07", "M-08", "M-12"].map((ref) => open(ref, "MEDIUM")),
      open("M-09", "MEDIUM", "MEDIUM"),
    ];
    const fixture = runFixture();
    fixture.results = [{ ...fixture.results[0], auditPrompt: { domain: "ACCESSIBILITY" }, findings }];

    expect(countExportSeverities(fixture)).toEqual(aggregateCounts(findings));
    expect(countExportSeverities(fixture)).toEqual({
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 9,
      LOW: 1,
      INFO: 0,
    });
  });

  it("counts fixed, resolved and accepted-risk findings, like the report lists them", () => {
    const fixture = runFixture();
    fixture.results[1].findings[0].status = "FIXED";
    fixture.results[0].findings[1].status = "ACCEPTED_RISK";

    expect(countExportSeverities(fixture)).toMatchObject({ CRITICAL: 1, LOW: 1 });
  });

  it("counts the hidden findings too when refinement failed", () => {
    expect(countExportSeverities(runFixture({ refinementRun: { status: "FAILED" } }))).toEqual({
      CRITICAL: 1,
      HIGH: 1,
      MEDIUM: 0,
      LOW: 1,
      INFO: 0,
    });
  });

  it("a severity with count 0 is exactly one a filtered export has nothing for", () => {
    for (const refinementStatus of ["COMPLETED", "FAILED"]) {
      const fixture = runFixture({ refinementRun: { status: refinementStatus } });
      fixture.results[1].findings[0].reviewedSeverity = "HIGH";
      const counts = countExportSeverities(fixture);
      for (const severity of severityOrder) {
        const reports = compileRunExport(fixture, { severities: [severity] });
        expect(reports.length > 0, `${refinementStatus} ${severity}`).toBe(counts[severity] > 0);
      }
    }
  });
});

describe("buildDomainReportZip", () => {
  it("writes one correctly named markdown file per report", async () => {
    const reports = compileRunExport(runFixture());
    const built = await buildDomainReportZip(
      reports,
      "My Project!",
      new Date("2026-05-27T10:00:00.000Z"),
      3,
    );

    const zip = unzipSync(new Uint8Array(built.content));

    expect(built.filename).toBe("my-project_audit_run-3_2026-05-27.zip");
    expect(Object.keys(zip).sort()).toEqual([
      "my-project_arch_2026-05-27.md",
      "my-project_sec_2026-05-27.md",
    ]);
    expect(strFromU8(zip["my-project_sec_2026-05-27.md"])).toContain(
      "Visible security finding",
    );

    // Entries carry the dated mtime (the JSZip→fflate migration risk): the ZIP
    // local file header at offset 12 holds the DOS date, encoded as
    // ((year-1980)<<9)|(month<<5)|day. For 2026-05-27 that's 23739.
    const bytes = new Uint8Array(built.content);
    const dosDate = bytes[12] | (bytes[13] << 8);
    expect(dosDate).toBe(((2026 - 1980) << 9) | (5 << 5) | 27);
  });

  it("names a filtered zip after its severities", async () => {
    const severities = ["CRITICAL", "HIGH"] as const;
    const reports = compileRunExport(runFixture(), { severities: [...severities] });
    const built = await buildDomainReportZip(
      reports,
      "My Project!",
      new Date("2026-05-27T10:00:00.000Z"),
      3,
      [...severities],
    );

    expect(built.filename).toBe("my-project_audit_run-3_2026-05-27_critical-high.zip");
  });
});
