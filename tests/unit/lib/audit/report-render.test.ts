import { describe, expect, it } from "vitest";
import { strFromU8, unzipSync } from "fflate";

import type { AuditDomain } from "@/generated/prisma";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import {
  buildDomainReportZip,
  compileRunExport,
  renderDomainReport,
  type CompileRunExportRun,
  type RenderFinding,
} from "@/lib/audit/report-render";

const MODEL_TEXT_NOTE =
  "> Text in this export comes from the model as written. Open it in a viewer that strips HTML.";

const COMPLETE: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 16,
  notEvaluated: [],
  complete: true,
};

function finding(input: Partial<RenderFinding> & Pick<RenderFinding, "findingRef" | "severity" | "title">): RenderFinding {
  return {
    status: "OPEN",
    lineageStatus: "NEW",
    description: `${input.title} description`,
    filePath: "src/app.ts",
    lineNumber: 12,
    codeSnippet: `${input.title} snippet`,
    suggestion: `${input.title} suggestion`,
    ...input,
  };
}

describe("renderDomainReport", () => {
  it("places one model-text and HTML-viewer note in the first five lines, even without content", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "A",
      score: 95,
      cleanupEffort: "XS",
      summary: null,
      findings: [],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown.split("\n").slice(0, 5)).toContain(MODEL_TEXT_NOTE);
    expect(markdown.split(MODEL_TEXT_NOTE)).toHaveLength(2);
  });

  it("preserves model Markdown and HTML bytes in single-domain and zipped exports", async () => {
    const summary = 'Model *summary* — café with <img src="/api/health"> and ![diagram](/api/health).';
    const description = 'First line.  \nSecond <a href="/api/health">line</a> & `code`.';
    const suggestion = 'Keep <script>alert("example")</script> as written.\n\n- **one**';
    const codeSnippet = '<section data-value="a&b">\n  <!-- raw snippet -->\n</section>';
    const completedAt = "2026-12-16T00:00:00.000Z";
    const domains: AuditDomain[] = ["SECURITY", "TESTING"];
    const run = {
      completedAt,
      phasePlan: [domains],
      results: domains.map((domain) => ({
        id: `result-${domain}`,
        auditPrompt: { domain },
        grade: "B",
        gradeRefined: null,
        findingsCompleteAt: new Date(completedAt),
        createdAt: new Date(completedAt),
        markdownRaw: "report",
        summary,
        findings: [finding({
          findingRef: "H-01",
          severity: "HIGH",
          title: "Raw model text",
          description,
          suggestion,
          codeSnippet,
        })],
      })),
    };
    const [single] = compileRunExport(run, { domain: "SECURITY" });
    const reports = compileRunExport(run);
    const zipped = await buildDomainReportZip(reports, "Example", completedAt);
    const entries = Object.values(unzipSync(new Uint8Array(zipped.content)))
      .map((entry) => strFromU8(entry));

    expect(entries).toHaveLength(2);
    expect(entries).toContain(single.markdown);
    for (const markdown of [single.markdown, ...entries]) {
      expect(markdown.split("\n").slice(0, 5)).toContain(MODEL_TEXT_NOTE);
      expect(markdown.split(MODEL_TEXT_NOTE)).toHaveLength(2);
      expect(markdown).toContain(`## Summary\n\n${summary}\n\n## Active`);
      expect(markdown).toContain(`Description:\n${description}\n\nSuggestion:`);
      expect(markdown).toContain(`Suggestion:\n${suggestion}\n\nCode snippet:`);
      expect(markdown).toContain(`\`\`\`text\n${codeSnippet}\n\`\`\``);
    }
  });

  it("renders visible findings across tiers with lineage tags and severity order", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "C",
      score: 72,
      cleanupEffort: "M",
      summary: "Auth needs attention.",
      findings: [
        finding({
          findingRef: "I-01",
          severity: "INFO",
          title: "Informational note",
          lineageStatus: "NEW",
        }),
        finding({
          findingRef: "H-01",
          severity: "HIGH",
          title: "Carried high issue",
          lineageStatus: "CARRIED_OVER",
        }),
        finding({
          findingRef: "C-01",
          severity: "CRITICAL",
          title: "New critical issue",
          lineageStatus: "NEW",
        }),
        finding({
          findingRef: "L-01",
          severity: "LOW",
          status: "FIXED",
          title: "Fixed issue",
          lineageStatus: "CARRIED_OVER",
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain("# Security Audit Report");
    expect(markdown).toContain("Grade: C (72/100)");
    // Only active (grade-bearing) findings count — the FIXED L-01 LOW
    // drops out, so LOW: 0 even though it's still listed under Resolved / Fixed.
    expect(markdown).toContain("Active severity counts: CRITICAL: 1 | HIGH: 1 | MEDIUM: 0 | LOW: 0 | INFO: 1 (INFO excluded from grade)");
    expect(markdown).toContain("### C-01 - New critical issue [NEW]");
    expect(markdown).toContain("### H-01 - Carried high issue [CARRIED OVER]");
    expect(markdown).toContain("### I-01 - Informational note [NEW]");
    expect(markdown).toContain("### L-01 - Fixed issue [FIXED]");
    expect(markdown).toContain("These findings are resolved or fixed — listed here for completeness, not action.");

    expect(markdown.indexOf("## Active")).toBeLessThan(markdown.indexOf("## Resolved / Fixed"));
    expect(markdown.indexOf("### C-01")).toBeLessThan(markdown.indexOf("### H-01"));
    expect(markdown.indexOf("### H-01")).toBeLessThan(markdown.indexOf("### I-01"));
  });

  it("labels comparative summaries as new observations with an explanatory note", () => {
    const markdown = renderDomainReport({
      domain: "TESTING",
      grade: "B",
      score: 84,
      cleanupEffort: "S",
      summary: "New test gaps were found.",
      findings: [
        finding({
          findingRef: "M-01",
          severity: "MEDIUM",
          title: "Missing integration test",
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: true },
    });

    expect(markdown).toContain("## New observations");
    expect(markdown).toContain("Describes only findings newly surfaced in this run; the list below includes carried-over findings too.");
    expect(markdown).not.toContain("## Summary");
  });

  it("renders redacted persisted text verbatim", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "D",
      score: 61,
      cleanupEffort: "M",
      summary: "API key is redacted.",
      findings: [
        finding({
          findingRef: "S-01",
          severity: "HIGH",
          title: "Persisted key reference",
          description: "The stored finding says sk-***REDACTED***.",
          codeSnippet: "OPENAI_API_KEY=sk-***REDACTED***",
          suggestion: "Rotate sk-***REDACTED*** and remove it from source.",
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain("sk-***REDACTED***");
    expect(markdown).not.toContain("sk-live-cleartext");
  });

  it("uses the title (not the raw id) in the heading when findingRef is missing", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "C",
      score: 70,
      cleanupEffort: "M",
      summary: null,
      findings: [
        finding({
          id: "clabc123raw",
          findingRef: null,
          severity: "HIGH",
          title: "Analyzer finding without a ref",
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain("### Analyzer finding without a ref [NEW]");
    expect(markdown).not.toContain("clabc123raw");
  });

  it("omits the prose block for null summary and handles empty findings", () => {
    const markdown = renderDomainReport({
      domain: "PERFORMANCE",
      grade: "A",
      score: 96,
      cleanupEffort: "XS",
      summary: null,
      findings: [],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain("# Performance Audit Report");
    expect(markdown).not.toContain("## Summary");
    expect(markdown).toContain("No active findings in this domain.");
  });

  it("escalates the code fence when the snippet itself contains backticks", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "C",
      score: 70,
      cleanupEffort: "M",
      summary: null,
      findings: [
        finding({
          findingRef: "C-01",
          severity: "CRITICAL",
          title: "Snippet with a fenced block",
          codeSnippet: "before\n```js\nconst x = 1;\n```\nafter",
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    // The inner ``` (run of 3) forces a 4-backtick outer fence so the block stays intact.
    expect(markdown).toContain("````text\n");
    expect(markdown).toContain("```js\nconst x = 1;\n```");
    expect(markdown).toContain("````\n");
  });

  it("tags an accepted-risk finding and places it under the Accepted risk tier", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "C",
      score: 70,
      cleanupEffort: "M",
      summary: null,
      findings: [
        finding({
          findingRef: "M-09",
          severity: "MEDIUM",
          title: "Known accepted risk",
          status: "ACCEPTED_RISK",
          lineageStatus: null,
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain("## Accepted risk");
    expect(markdown).toContain("### M-09 - Known accepted risk [ACCEPTED RISK]");
    expect(markdown.indexOf("## Accepted risk")).toBeLessThan(
      markdown.indexOf("### M-09"),
    );
  });

  it("tags a false positive and places it under its own tier, after Accepted risk", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "C",
      score: 70,
      cleanupEffort: "M",
      summary: null,
      findings: [
        finding({
          findingRef: "L-02",
          severity: "LOW",
          title: "Fixed issue",
          status: "FIXED",
          lineageStatus: null,
        }),
        finding({
          findingRef: "M-10",
          severity: "MEDIUM",
          title: "Not a real issue",
          status: "FALSE_POSITIVE",
          lineageStatus: null,
        }),
        finding({
          findingRef: "M-09",
          severity: "MEDIUM",
          title: "Known accepted risk",
          status: "ACCEPTED_RISK",
          lineageStatus: null,
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).not.toContain("## Active");
    expect(markdown).toContain("## False positive");
    expect(markdown).toContain("### M-10 - Not a real issue [FALSE POSITIVE]");
    expect(markdown.indexOf("## Accepted risk")).toBeLessThan(
      markdown.indexOf("## False positive"),
    );
    expect(markdown.indexOf("## False positive")).toBeLessThan(
      markdown.indexOf("### M-10"),
    );
    expect(markdown.indexOf("### M-10")).toBeLessThan(
      markdown.indexOf("## Resolved / Fixed"),
    );
  });

  it("buckets an unrecognized severity as INFO in counts and the finding line", () => {
    const markdown = renderDomainReport({
      domain: "SECURITY",
      grade: "C",
      score: 70,
      cleanupEffort: "M",
      summary: null,
      findings: [
        finding({
          findingRef: "X-01",
          severity: "NOT_A_REAL_SEVERITY",
          title: "Unknown severity finding",
        }),
      ],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain("Active severity counts: CRITICAL: 0 | HIGH: 0 | MEDIUM: 0 | LOW: 0 | INFO: 1 (INFO excluded from grade)");
    expect(markdown).toContain("Severity: INFO");
  });
});

// The auditor writes a raw severity-count table into its "## Summary" section
// (the a11y run of 2026-11-25 stored this one). Refinement then hid H-03, so the
// raw table said HIGH 3 while the computed header said HIGH 2.
const A11Y_PROSE =
  "The app has a good base: a skip link, a `<main>`, labeled sign-in fields, and good chart alternatives in `spider-chart.tsx`. I found no CRITICAL issue.";
const RAW_COUNT_TABLE = [
  "| Severity | Count |",
  "|----------|-------|",
  "| CRITICAL | 0 |",
  "| HIGH | 3 |",
  "| MEDIUM | 9 |",
  "| LOW | 7 |",
  "| INFO | 1 |",
].join("\n");

describe("renderDomainReport: the auditor's summary tables", () => {
  const twoHighs = [
    finding({ findingRef: "H-01", severity: "HIGH", title: "Icon-only links have no accessible name" }),
    finding({ findingRef: "H-02", severity: "HIGH", title: "Table rows work with a mouse click only" }),
  ];

  it("drops the raw count table, so the summary cannot contradict the computed counts", () => {
    const markdown = renderDomainReport({
      domain: "ACCESSIBILITY",
      grade: "D",
      score: 65,
      cleanupEffort: "L",
      summary: `${A11Y_PROSE}\n\n${RAW_COUNT_TABLE}`,
      findings: twoHighs,
      severityFilter: ["HIGH"],
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain("Active severity counts: CRITICAL: 0 | HIGH: 2 |");
    expect(markdown).toContain(`## Summary\n\n${A11Y_PROSE}\n\n## Active`);
    expect(markdown).not.toContain("| Severity | Count |");
    expect(markdown).not.toContain("| HIGH | 3 |");
  });

  it("drops the table under New observations in a comparative export", () => {
    const markdown = renderDomainReport({
      domain: "ACCESSIBILITY",
      grade: "D",
      score: 65,
      cleanupEffort: "L",
      summary: `${A11Y_PROSE}\n\n${RAW_COUNT_TABLE}`,
      findings: twoHighs,
      coverage: COMPLETE,
      meta: { isComparative: true },
    });

    expect(markdown).toContain("## New observations");
    expect(markdown).toContain(`${A11Y_PROSE}\n\n## Active`);
    expect(markdown).not.toContain("| HIGH | 3 |");
  });

  it("omits the Summary section when the summary is only a count table", () => {
    const markdown = renderDomainReport({
      domain: "ACCESSIBILITY",
      grade: "D",
      score: 65,
      cleanupEffort: "L",
      summary: RAW_COUNT_TABLE,
      findings: twoHighs,
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).not.toContain("## Summary");
    expect(markdown).not.toContain("| HIGH | 3 |");
  });

  it("omits the New observations section and its note when only a table is left", () => {
    const markdown = renderDomainReport({
      domain: "ACCESSIBILITY",
      grade: "D",
      score: 65,
      cleanupEffort: "L",
      summary: RAW_COUNT_TABLE,
      findings: twoHighs,
      coverage: COMPLETE,
      meta: { isComparative: true },
    });

    expect(markdown).not.toContain("## New observations");
    expect(markdown).not.toContain("Describes only findings newly surfaced");
  });

  it("keeps the text around a table byte-identical", () => {
    const before = "First `a | b` and *emphasis*, with a [link][docs].";
    const after = "- one item\n- two items\n\n[docs]: https://example.com";
    const markdown = renderDomainReport({
      domain: "ACCESSIBILITY",
      grade: "D",
      score: 65,
      cleanupEffort: "L",
      summary: `${before}\n\n${RAW_COUNT_TABLE}\n\n${after}`,
      findings: twoHighs,
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain(`## Summary\n\n${before}\n\n${after}\n\n## Active`);
  });

  it("keeps a table nested in a blockquote, as the summary card does", () => {
    const quoted = "> | Pattern | Files |\n> |---|---|\n> | icon buttons | 4 |";
    const markdown = renderDomainReport({
      domain: "ACCESSIBILITY",
      grade: "D",
      score: 65,
      cleanupEffort: "L",
      summary: `${A11Y_PROSE}\n\n${quoted}`,
      findings: twoHighs,
      coverage: COMPLETE,
      meta: { isComparative: false },
    });

    expect(markdown).toContain(`## Summary\n\n${A11Y_PROSE}\n\n${quoted}\n\n## Active`);
  });
});

describe("renderDomainReport: a partial run", () => {
  const partial: RunCoverage = {
    basis: "plan",
    planned: 16,
    evaluated: 13,
    notEvaluated: [
      { domain: "TESTING", outcome: "FAILED" },
      { domain: "DEVOPS", outcome: "FAILED" },
      { domain: "LOGGING", outcome: "MISSING" },
    ],
    complete: false,
  };
  const FINDINGS_NOTE =
    "The audit of this domain did not finish. The findings below come from static analysis or an earlier run.";
  const notAudited = {
    grade: null,
    score: null,
    cleanupEffort: null,
    summary: null,
    findings: [],
    coverage: partial,
    meta: { isComparative: false },
  };

  it("names every domain that was not audited, under the header of an audited domain", () => {
    const markdown = renderDomainReport({
      ...notAudited,
      domain: "SECURITY",
      grade: "A",
      score: 95,
      cleanupEffort: "XS",
    });

    expect(markdown).toBe(
      [
        "# Security Audit Report",
        "",
        MODEL_TEXT_NOTE,
        "",
        "Run coverage: 13 of 16 domains audited. Not audited: TESTING, DEVOPS, LOGGING.",
        "",
        "Grade: A (95/100)",
        "Cleanup effort: XS",
        "Active severity counts: CRITICAL: 0 | HIGH: 0 | MEDIUM: 0 | LOW: 0 | INFO: 0 (INFO excluded from grade)",
        "",
        "No active findings in this domain.",
        "",
      ].join("\n"),
    );
  });

  it("prints no coverage line on a complete run", () => {
    const markdown = renderDomainReport({ ...notAudited, domain: "SECURITY", coverage: COMPLETE });

    expect(markdown).not.toContain("Run coverage");
  });

  it.each([
    {
      domain: "DEVOPS",
      label: "DevOps",
      failureReason: "The engine stopped before the report.",
      reason: "The engine stopped before the report.",
    },
    {
      domain: "TESTING",
      label: "Testing",
      failureReason: null,
      reason: "The audit of this domain did not finish.",
    },
    {
      domain: "LOGGING",
      label: "Logging",
      failureReason: null,
      reason: "No result was recorded for this domain.",
    },
  ])("says why $domain was not audited, and nothing else", ({ domain, label, failureReason, reason }) => {
    expect(renderDomainReport({ ...notAudited, domain, failureReason })).toBe(
      [
        `# ${label} Audit Report`,
        "",
        MODEL_TEXT_NOTE,
        "",
        "Run coverage: 13 of 16 domains audited. Not audited: TESTING, DEVOPS, LOGGING.",
        "",
        "Status: Not audited",
        `Reason: ${reason}`,
        "",
      ].join("\n"),
    );
  });

  describe("with findings on the domain that failed", () => {
    const findings = [
      finding({ findingRef: "H-01", severity: "HIGH", title: "Static finding" }),
      finding({ findingRef: "L-01", severity: "LOW", title: "Fixed finding", status: "FIXED" }),
    ];

    it("lists them under their tier, after the note, with counts and no grade", () => {
      const markdown = renderDomainReport({ ...notAudited, domain: "DEVOPS", findings });

      expect(markdown).toContain(
        "Active severity counts: CRITICAL: 0 | HIGH: 1 | MEDIUM: 0 | LOW: 0 | INFO: 0\n",
      );
      expect(markdown).toContain(`\n${FINDINGS_NOTE}\n\n## Active\n`);
      expect(markdown).toContain("### H-01 - Static finding");
      expect(markdown.indexOf("### H-01 - Static finding")).toBeLessThan(
        markdown.indexOf("## Resolved / Fixed"),
      );
      expect(markdown).not.toMatch(/grade|Cleanup effort/i);
    });

    it("a filter that matches says that the counts cover the whole domain", () => {
      const markdown = renderDomainReport({
        ...notAudited,
        domain: "DEVOPS",
        findings,
        severityFilter: ["LOW"],
      });

      expect(markdown).toContain(
        "> Filtered export: lists only LOW findings. The severity counts cover the whole domain, not only this list.\n",
      );
      expect(markdown).toContain("HIGH: 1");
      expect(markdown).not.toContain("Static finding");
      expect(markdown).toContain("Fixed finding");
    });

    it("prints no counts when every listed finding is closed", () => {
      const fixedOnly = findings.filter(({ status }) => status === "FIXED");
      const report = { ...notAudited, domain: "DEVOPS", findings: fixedOnly };

      for (const markdown of [
        renderDomainReport(report),
        renderDomainReport({ ...report, severityFilter: ["LOW"] }),
      ]) {
        expect(markdown).toContain("Fixed finding");
        expect(markdown).not.toMatch(/severity counts/i);
      }
    });

    it("a filter with no match prints no counts and no empty-list text", () => {
      const markdown = renderDomainReport({
        ...notAudited,
        domain: "DEVOPS",
        findings,
        severityFilter: ["CRITICAL"],
      });

      expect(markdown).toContain("Status: Not audited");
      expect(markdown.endsWith("> Filtered export: lists only CRITICAL findings.\n")).toBe(true);
      expect(markdown).not.toContain("Active severity counts");
      expect(markdown).not.toContain(FINDINGS_NOTE);
    });
  });
});

describe("compileRunExport: a domain whose audit failed", () => {
  function partialRun(): CompileRunExportRun {
    return {
      completedAt: "2026-12-16T00:00:00.000Z",
      phasePlan: [["SECURITY"], ["DEVOPS"]],
      results: [
        {
          id: "result-security",
          auditPrompt: { domain: "SECURITY" },
          grade: null,
          gradeRefined: "A",
          findingsCompleteAt: new Date("2026-12-16T00:00:00.000Z"),
          createdAt: new Date("2026-12-16T00:00:00.000Z"),
          // A clean report can quote the failure text.
          markdownRaw: "The log line `# DEVOPS Audit Failed` is handled.",
          summary: null,
          findings: [],
        },
        {
          id: "result-devops",
          auditPrompt: { domain: "DEVOPS" },
          grade: null,
          gradeRefined: null,
          findingsCompleteAt: null,
          createdAt: new Date("2026-12-16T00:00:00.000Z"),
          markdownRaw: "# DEVOPS Audit Failed\n\nError: The engine stopped before the report.",
          summary: null,
          findings: [],
        },
      ],
    };
  }

  it("gives it no grade, no score, no effort and no clean-domain text", () => {
    const [report] = compileRunExport(partialRun(), { domain: "DEVOPS" });

    const forbidden = [
      "Grade",
      "95/100",
      "Cleanup effort",
      "Active severity counts",
      "No active findings in this domain.",
    ];
    expect(forbidden.filter((text) => report.markdown.includes(text))).toEqual([]);
    expect(report.grade).toBeNull();
  });

  it("leaves out the summary that an earlier version stored on it", () => {
    const run = partialRun();
    run.results = run.results.map((result) => ({ ...result, summary: "The code is clean." }));

    const [devops] = compileRunExport(run, { domain: "DEVOPS" });
    const [security] = compileRunExport(run, { domain: "SECURITY" });

    expect(devops.markdown).not.toContain("The code is clean.");
    expect(security.markdown).toContain("The code is clean.");
  });

  it("control: keeps A/95 on a certified domain with zero findings", () => {
    const [report] = compileRunExport(partialRun(), { domain: "SECURITY" });

    expect(report.grade).toBe("A");
    expect(report.markdown).toContain("Grade: A (95/100)");
    expect(report.markdown).toContain("No active findings in this domain.");
  });
});
