// @vitest-environment node
/**
 * The scorecard body of a COMPILED AuditResult: summary,
 * explain-the-surprise notes, checks ordered by status, evidence capped.
 */
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";

import {
  renderScorecardMarkdown,
  SCORECARD_EVIDENCE_PER_CHECK,
  type ScorecardCheck,
  type ScorecardInput,
} from "@/lib/checklist/run/scorecard-markdown";

function check(overrides: Partial<ScorecardCheck>): ScorecardCheck {
  return {
    checkKey: "SEC-X",
    intent: "Intent",
    criterion: "Criterion",
    severity: "HIGH",
    class: "COMPILED",
    standardRefs: ["ASVS 4.1.1"],
    status: "PASS",
    reason: null,
    elementsExamined: 2,
    elementsExpected: 2,
    elementsFailed: 0,
    elementsExempted: 0,
    coverageFlag: false,
    carriedFailFromRunId: null,
    evidence: [],
    ...overrides,
  };
}

function input(checks: ScorecardCheck[], summary: Partial<ScorecardInput["summary"]> = {}): ScorecardInput {
  return {
    domain: "SECURITY",
    checklistVersion: 3,
    catalogVersion: 1,
    grade: "D",
    summary: { pass: 1, fail: 1, cannotEvaluate: 0, notApplicable: 0, skipped: 0, incomplete: false, previousFail: 0, ...summary },
    checks,
  };
}

describe("renderScorecardMarkdown", () => {
  it("renders the header, the summary table and an explanation of the mode", () => {
    const md = renderScorecardMarkdown(input([check({})]));
    expect(md).toContain("# SECURITY — compiled checklist");
    expect(md).toContain("Checklist v3 (catalog v1). Grade: D.");
    expect(md).toContain("| Pass | 1 |");
    expect(md).toContain("not on an open LLM audit");
  });

  it("orders checks FAIL → CANNOT_EVALUATE → PASS → NOT_APPLICABLE → SKIPPED", () => {
    const md = renderScorecardMarkdown(
      input([
        check({ checkKey: "A-SKIP", status: "SKIPPED" }),
        check({ checkKey: "B-PASS", status: "PASS" }),
        check({ checkKey: "C-NA", status: "NOT_APPLICABLE" }),
        check({ checkKey: "D-CE", status: "CANNOT_EVALUATE", reason: "FILE_SKIPPED" }),
        check({ checkKey: "E-FAIL", status: "FAIL", elementsFailed: 1 }),
      ])
    );
    const order = ["E-FAIL", "D-CE", "B-PASS", "C-NA", "A-SKIP"].map((key) => md.indexOf(`— ${key}:`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(md).toContain("### CANNOT EVALUATE (FILE_SKIPPED) — D-CE");
  });

  it("explains incomplete runs, carried failures, low coverage and exemptions", () => {
    const md = renderScorecardMarkdown(
      input(
        [
          check({
            status: "CANNOT_EVALUATE",
            reason: "ZERO_ELEMENTS",
            carriedFailFromRunId: "run-prev",
            coverageFlag: true,
            evidence: [
              {
                elementKey: "e1",
                filePath: "src/a.ts",
                lineNumber: 4,
                snippet: "eval(x)",
                verdict: "FAIL",
                exempt: true,
                acceptedRiskId: "ar-1",
              },
            ],
          }),
        ],
        { incomplete: true, previousFail: 1 }
      )
    );
    expect(md).toContain("**Incomplete:**");
    expect(md).toContain("keep the previous run's failure");
    expect(md).toContain("Failure carried forward from run run-prev.");
    expect(md).toContain("Low coverage");
    expect(md).toContain("` src/a.ts:4 ` — FAIL (accepted risk ar-1)");
    expect(md).toContain("  eval(x)");
  });

  it("caps the evidence per check and says how many more there are", () => {
    const evidence = Array.from({ length: SCORECARD_EVIDENCE_PER_CHECK + 3 }, (_, index) => ({
      elementKey: `e${index}`,
      filePath: `f${index}.ts`,
      lineNumber: 1,
      snippet: "",
      verdict: "PASS" as const,
      exempt: false,
    }));
    const md = renderScorecardMarkdown(input([check({ evidence })]));
    expect(md).toContain("… 3 more element(s)");
    expect(md).not.toContain(`f${SCORECARD_EVIDENCE_PER_CHECK}.ts`);
  });

  it("a file-level entry (line 0) shows the path alone and fences survive code", () => {
    const md = renderScorecardMarkdown(
      input([
        check({
          status: "FAIL",
          evidence: [
            { elementKey: "f", filePath: "src/huge.ts", lineNumber: 0, snippet: "", verdict: "CANNOT_EVALUATE", exempt: false },
            { elementKey: "g", filePath: "src/b.ts", lineNumber: 2, snippet: "```x```", verdict: "FAIL", exempt: false },
          ],
        }),
      ])
    );
    expect(md).toContain("` src/huge.ts ` — CANNOT_EVALUATE");
    expect(md).not.toContain("```x```");
  });

  it.each([
    ["`start.ts", "`start.ts", "``"],
    ["end.ts`", "end.ts`", "``"],
    ["a``b`c", "a``b`c", "```"],
    ["a\r# title\n- more", "a # title - more", "`"],
    ["`a```\n[link](url)`", "`a``` [link](url)`", "````"],
  ])("keeps %j in one inline code span on one evidence line", (filePath, displayed, delimiter) => {
    const evidence = [{ elementKey: "e", filePath, lineNumber: 0, snippet: "", verdict: "PASS" as const, exempt: false }];
    const md = renderScorecardMarkdown(input([check({ evidence })]));
    const line = md.slice(md.indexOf("- ")).trimEnd();
    expect(line).toBe(`- ${delimiter} ${displayed} ${delimiter} — PASS`);
    const paragraph = unified().use(remarkParse).parse(line.slice(2));
    expect(paragraph.children).toMatchObject([{
      type: "paragraph",
      children: [{ type: "inlineCode", value: displayed }, { type: "text", value: " — PASS" }],
    }]);
  });

  it("is deterministic", () => {
    const checks = [check({ checkKey: "B" }), check({ checkKey: "A" })];
    expect(renderScorecardMarkdown(input(checks))).toBe(renderScorecardMarkdown(input([...checks].reverse())));
  });
});
