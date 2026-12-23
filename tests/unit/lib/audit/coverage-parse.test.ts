import { describe, expect, it, vi } from "vitest";

// `parseCoverageSection` lives in parser.ts, which also
// imports `FindingSeverity` from the generated Prisma client and the Winston
// logger — mock both the same way tests/unit/lib/audit-parser.test.ts does,
// so this file has no live DB/log side effects.
vi.mock("@/lib/logger", () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/generated/prisma", () => ({
  FindingSeverity: {
    CRITICAL: "CRITICAL",
    HIGH: "HIGH",
    MEDIUM: "MEDIUM",
    LOW: "LOW",
    INFO: "INFO",
  },
}));

import { log } from "@/lib/logger";
import { parseCoverageSection } from "@/lib/audit/parser";

describe("parseCoverageSection", () => {
  it("parses a well-formed ## Coverage section with all three states", () => {
    const md = `## Coverage
1. Failure Handling in Code: covered — findings: H-01, M-02
2. API Error Contract: covered — clean
3. Test Suite Adequacy: not covered — no test infra changes examined this run
`;
    const result = parseCoverageSection(md);
    expect(result).toEqual({
      sections: [
        {
          title: "Failure Handling in Code",
          status: "covered_findings",
          findingRefs: ["H-01", "M-02"],
        },
        { title: "API Error Contract", status: "covered_clean" },
        {
          title: "Test Suite Adequacy",
          status: "not_covered",
          reason: "no test infra changes examined this run",
        },
      ],
    });
  });

  it("parses bullet-list ('- ') entries the same as numbered entries", () => {
    const md = `## Coverage
- Failure Handling: covered — clean
- Business Rules: not covered — out of scope for this diff
`;
    const result = parseCoverageSection(md);
    expect(result).toEqual({
      sections: [
        { title: "Failure Handling", status: "covered_clean" },
        { title: "Business Rules", status: "not_covered", reason: "out of scope for this diff" },
      ],
    });
  });

  it("stops at the next heading and ignores unrelated trailing content", () => {
    const md = `## Coverage
1. Failure Handling: covered — clean

## Some Other Section
This should not be parsed as coverage.
`;
    const result = parseCoverageSection(md);
    expect(result).toEqual({
      sections: [{ title: "Failure Handling", status: "covered_clean" }],
    });
  });

  it("returns null and warns when there is no ## Coverage heading at all", () => {
    vi.mocked(log.warn).mockClear();
    const md = `## Findings\n### H-01: Some issue\n**Risk:** Bad\n`;
    const result = parseCoverageSection(md);
    expect(result).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("No ## Coverage section found")
    );
  });

  it("returns null and warns when the section exists but no line matches the mandated states (malformed)", () => {
    vi.mocked(log.warn).mockClear();
    const md = `## Coverage
This section is free-form prose and does not follow the required covered/not-covered format.
`;
    const result = parseCoverageSection(md);
    expect(result).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("no entries could be parsed"),
      expect.anything()
    );
  });

  it("skips a line that matches none of the 3 mandated states without failing the whole section", () => {
    const md = `## Coverage
1. Failure Handling: covered — clean
2. Weird Status: half-covered — nonsense (does not match any state)
3. Test Suite Adequacy: not covered — no time this run
`;
    const result = parseCoverageSection(md);
    // Line 2 matches none of NOT_COVERED/COVERED_FINDINGS/COVERED_CLEAN, so
    // it is silently skipped — the well-formed lines around it still parse.
    expect(result).toEqual({
      sections: [
        { title: "Failure Handling", status: "covered_clean" },
        { title: "Test Suite Adequacy", status: "not_covered", reason: "no time this run" },
      ],
    });
  });

  it("trims and splits comma-separated finding refs", () => {
    const md = `## Coverage
1. Section A: covered — findings: C-01,  H-02 ,M-03
`;
    const result = parseCoverageSection(md);
    expect(result?.sections[0].findingRefs).toEqual(["C-01", "H-02", "M-03"]);
  });

  // Regression, found in a live validation run (2026-08-09): a real
  // model answer appended prose justification after the refs. Splitting the
  // tail on commas turned every clause into a "finding ref", so coverageJson
  // shipped sentences where readers expect ids to join against.
  it("extracts only real finding ids when the model appends prose after them", () => {
    const md = `## Coverage
1. Authentication: covered — findings: H-01. Independently confirmed clean: \`allowDangerousEmailAccountLinking\` absent (safe default), consistent with the \`Session\` Prisma model, so \`DELETE /api/me\` revokes live sessions
2. Secrets: covered — findings: M-01, no hardcoded real secrets found, only placeholders in \`.env.example\`
`;
    const result = parseCoverageSection(md);
    expect(result?.sections[0].findingRefs).toEqual(["H-01"]);
    expect(result?.sections[1].findingRefs).toEqual(["M-01"]);
  });

  // A `covered — findings:` line whose tail carries no parseable id at all is
  // not evidence of coverage; recording it with an empty ref list would let
  // 47b's recall metric count a section it cannot join to any finding.
  it("drops a covered_findings line that carries no parseable finding id", () => {
    const md = `## Coverage
1. Section A: covered — findings: see the discussion above
2. Section B: covered — findings: L-02
`;
    const result = parseCoverageSection(md);
    expect(result?.sections).toEqual([
      { title: "Section B", status: "covered_findings", findingRefs: ["L-02"] },
    ]);
  });

  it("splits a line on its first colon, so a state named later in the line does not win", () => {
    const md = `## Coverage
1. Section A: covered — findings: H-01. Rate limits: not covered — no time
`;
    expect(parseCoverageSection(md)?.sections).toEqual([
      { title: "Section A", status: "covered_findings", findingRefs: ["H-01"] },
    ]);
  });

  it.each([
    "1. Section A — covered — clean",
    "1. Part 2: Section A: covered — clean",
    "1. **Section A:** covered — clean",
  ])("skips %j: the state does not come right after the first colon", (line) => {
    const result = parseCoverageSection(`## Coverage\n${line}\n2. Section B: covered — clean\n`);
    expect(result?.sections).toEqual([{ title: "Section B", status: "covered_clean" }]);
  });
});

// The model writes the report, so an audited repo can shape these lines.
describe("parseCoverageSection — long lines", () => {
  const SIZE = 64 * 1024;
  const LINE_LIMIT = 2_000;
  const atLimit = (head: string, fill: string, tail: string) =>
    head + fill.repeat(LINE_LIMIT - head.length - tail.length) + tail;

  it.each([
    ["64 KiB of spaces, then 64 KiB of colons", " ".repeat(SIZE) + ":".repeat(SIZE)],
    ["a title and 64 KiB of spaces", `Section${" ".repeat(SIZE)}x`],
    ["a title and 64 KiB of colons", `Section${":".repeat(SIZE)}x`],
    // The limit does not skip these lines: the patterns themselves are linear.
    ["500 lines of spaces at the limit", `${atLimit("Section", " ", "x")}\n`.repeat(500)],
    ["500 lines of colons at the limit", `${atLimit("Section", ":", "x")}\n`.repeat(500)],
    ["500 titles of dashes at the limit", `${atLimit("S", "-", "x: covered — clean")}\n`.repeat(500)],
  ])("parses %s in under 100 ms", (_name, body) => {
    const md = `## Coverage\n1. First: covered — clean\n${body}\n2. Last: not covered — no time\n`;

    const started = performance.now();
    const result = parseCoverageSection(md);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(100);
    expect(result?.sections[0]).toEqual({ title: "First", status: "covered_clean" });
    expect(result?.sections.at(-1)).toEqual({
      title: "Last",
      status: "not_covered",
      reason: "no time",
    });
  });

  it("reads a line of 2 000 characters and skips a longer one", () => {
    const line = atLimit("1. At the limit: not covered — ", "r", "");
    expect(line).toHaveLength(LINE_LIMIT);

    const result = parseCoverageSection(
      `## Coverage\n${line}\n${line.replace("At the limit", "Past the limit")}\n`
    );

    expect(result?.sections.map((section) => section.title)).toEqual(["At the limit"]);
  });

  it("counts leading and trailing spaces toward the line limit", () => {
    const entry = "Padded: covered — clean";
    const md = [
      "## Coverage",
      entry.padStart(LINE_LIMIT + 1),
      entry.padEnd(LINE_LIMIT + 1),
      "Kept: covered — clean".padEnd(LINE_LIMIT),
    ].join("\r\n");
    expect(parseCoverageSection(md)?.sections).toEqual([{ title: "Kept", status: "covered_clean" }]);
  });

  it("scrubs overlapping Bearer tokens and an email split by the preview limit", () => {
    vi.mocked(log.warn).mockClear();
    const prefix = "Auth: covered — findings: none ";
    const head = prefix.padEnd(489, "x") + " ";
    parseCoverageSection(
      `## Coverage\n${head}sensitivevalue@example.net\n${prefix}Bearer sk-fake.privatepart\n`
    );
    const warning = "[Parser] Coverage line claims findings but names none";
    expect(log.warn).toHaveBeenCalledWith(warning, { line: `${head}s***e@exam` });
    expect(log.warn).toHaveBeenCalledWith(warning, { line: `${prefix}Bearer ***REDACTED***` });
  });

  it("cuts the logged line to 500 characters, after redaction", () => {
    vi.mocked(log.warn).mockClear();
    const secret = "sk-testAbCdEfGhIjKlMnOpQrStUvWxYz";
    const head = "Section A: covered — findings: none ".padEnd(489, "x") + " ";
    expect(head).toHaveLength(490);

    parseCoverageSection(`## Coverage\n${head}${secret} ${"y".repeat(1_000)}\n`);

    // The mask itself is cut, not the secret: no character of its body is left.
    expect(log.warn).toHaveBeenCalledWith(
      "[Parser] Coverage line claims findings but names none",
      { line: `${head}sk-***REDA` }
    );
  });
});
