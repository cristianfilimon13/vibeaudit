// @vitest-environment node
/**
 * The verdict of a COMPILED check: PASS, FAIL,
 * ZERO_ELEMENTS, a skipped / unparseable file, coverage, orphan violations.
 */
import { describe, expect, it } from "vitest";

import { computeElementKey } from "@/lib/checklist/element-key";
import { evaluateCompiled, type FileIssue, type ResolvedMatch } from "@/lib/checklist/run/evaluate-compiled";

function match(path: string, startLine: number, endLine: number, key: string, snippet = `line ${startLine}`): ResolvedMatch {
  return { path, startLine, endLine, elementKey: key, snippet };
}

const NO_ISSUES = new Map<string, FileIssue>();

describe("evaluateCompiled", () => {
  it("passes when every inventory element is clean", () => {
    const result = evaluateCompiled({
      inventory: [match("a.ts", 1, 5, "k-a"), match("b.ts", 1, 5, "k-b")],
      violations: [],
      expected: { count: 2, files: ["a.ts", "b.ts"] },
      fileIssues: NO_ISSUES,
    });
    expect(result.status).toBe("PASS");
    expect(result.reason).toBeNull();
    expect(result.elementsExamined).toBe(2);
    expect(result.elementsFailed).toBe(0);
    expect(result.elementsExpected).toBe(2);
    expect(result.coverageFlag).toBe(false);
    expect(result.elements.map((e) => e.verdict)).toEqual(["PASS", "PASS"]);
  });

  it("fails on the element that holds a violation, keyed on the inventory element", () => {
    const result = evaluateCompiled({
      inventory: [match("a.ts", 1, 10, "k-a"), match("b.ts", 1, 5, "k-b")],
      violations: [match("a.ts", 3, 3, "k-violation", "eval(x)")],
      expected: { count: 2, files: ["a.ts", "b.ts"] },
      fileIssues: NO_ISSUES,
    });
    expect(result.status).toBe("FAIL");
    expect(result.elementsFailed).toBe(1);
    expect(result.elementsExamined).toBe(2);
    expect(result.elements[0]).toEqual({
      elementKey: "k-a",
      filePath: "a.ts",
      lineNumber: 3,
      snippet: "eval(x)",
      verdict: "FAIL",
    });
    expect(result.elements[1]).toMatchObject({ elementKey: "k-b", verdict: "PASS" });
  });

  it("counts a violation outside every inventory element as its own failed element", () => {
    const result = evaluateCompiled({
      inventory: [match("a.ts", 1, 3, "k-a")],
      violations: [match("c.ts", 7, 7, "k-orphan")],
      expected: null,
      fileIssues: NO_ISSUES,
    });
    expect(result.status).toBe("FAIL");
    expect(result.elementsExamined).toBe(2);
    expect(result.elements[0]).toMatchObject({ elementKey: "k-orphan", filePath: "c.ts", lineNumber: 7 });
  });

  it("two violations in the same element count once", () => {
    const result = evaluateCompiled({
      inventory: [match("a.ts", 1, 10, "k-a")],
      violations: [match("a.ts", 2, 2, "v1"), match("a.ts", 5, 5, "v2")],
      expected: null,
      fileIssues: NO_ISSUES,
    });
    expect(result.elementsFailed).toBe(1);
    expect(result.elements.filter((e) => e.verdict === "FAIL")).toHaveLength(1);
  });

  it("is CANNOT_EVALUATE / ZERO_ELEMENTS without elements", () => {
    const result = evaluateCompiled({ inventory: [], violations: [], expected: { count: 0, files: [] }, fileIssues: NO_ISSUES });
    expect(result.status).toBe("CANNOT_EVALUATE");
    expect(result.reason).toBe("ZERO_ELEMENTS");
    expect(result.elements).toEqual([]);
  });

  it("never passes on a file of its elements the scan skipped (FILE_SKIPPED)", () => {
    const result = evaluateCompiled({
      inventory: [match("src/lib/a.ts", 1, 3, "k-a")],
      violations: [],
      expected: { count: 2, files: ["src/lib/a.ts", "src/lib/huge.ts"] },
      fileIssues: new Map<string, FileIssue>([["src/lib/huge.ts", "over_max_bytes"]]),
    });
    expect(result.status).toBe("CANNOT_EVALUATE");
    expect(result.reason).toBe("FILE_SKIPPED");
    const skipped = result.elements.find((e) => e.verdict === "CANNOT_EVALUATE");
    expect(skipped).toEqual({
      elementKey: computeElementKey({ filePath: "src/lib/huge.ts", symbol: null, firstLine: "" }),
      filePath: "src/lib/huge.ts",
      lineNumber: 0,
      snippet: "",
      verdict: "CANNOT_EVALUATE",
    });
  });

  it("reports PARSE_ERROR, then TIMEOUT, when no file was skipped outright", () => {
    const parse = evaluateCompiled({
      inventory: [match("a.ts", 1, 3, "k-a")],
      violations: [],
      expected: null,
      fileIssues: new Map<string, FileIssue>([["a.ts", "PARSE_ERROR"]]),
    });
    expect(parse.reason).toBe("PARSE_ERROR");
    const timeout = evaluateCompiled({
      inventory: [match("a.ts", 1, 3, "k-a")],
      violations: [],
      expected: null,
      fileIssues: new Map<string, FileIssue>([["a.ts", "TIMEOUT"]]),
    });
    expect(timeout.reason).toBe("TIMEOUT");
  });

  it("a known failure stands even when another file was skipped", () => {
    const result = evaluateCompiled({
      inventory: [match("a.ts", 1, 3, "k-a")],
      violations: [match("a.ts", 2, 2, "v")],
      expected: { count: 2, files: ["a.ts", "huge.ts"] },
      fileIssues: new Map<string, FileIssue>([["huge.ts", "over_max_bytes"]]),
    });
    expect(result.status).toBe("FAIL");
    expect(result.reason).toBeNull();
  });

  it("ignores issues on files outside the check's elements", () => {
    const result = evaluateCompiled({
      inventory: [match("a.ts", 1, 3, "k-a")],
      violations: [],
      expected: { count: 1, files: ["a.ts"] },
      fileIssues: new Map<string, FileIssue>([["other.ts", "not_scanned"]]),
    });
    expect(result.status).toBe("PASS");
  });

  it("flags coverage under 50 % of the expected count", () => {
    const result = evaluateCompiled({
      inventory: [match("a.ts", 1, 3, "k-a")],
      violations: [],
      expected: { count: 3, files: ["a.ts", "b.ts", "c.ts"] },
      fileIssues: NO_ISSUES,
    });
    expect(result.coverageFlag).toBe(true);
    expect(result.status).toBe("PASS");
  });

  it("is deterministic: input order does not change the output", () => {
    const inventory = [match("b.ts", 1, 3, "k-b"), match("a.ts", 1, 3, "k-a")];
    const violations = [match("b.ts", 2, 2, "v")];
    const first = evaluateCompiled({ inventory, violations, expected: null, fileIssues: NO_ISSUES });
    const second = evaluateCompiled({
      inventory: [...inventory].reverse(),
      violations,
      expected: null,
      fileIssues: NO_ISSUES,
    });
    expect(second).toEqual(first);
  });
});
