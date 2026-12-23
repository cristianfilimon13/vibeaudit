import { describe, it, expect, vi } from "vitest";

// Mock logger before importing parser
vi.mock("@/lib/logger", () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock Prisma enums
vi.mock("@/generated/prisma", () => ({
  FindingSeverity: {
    CRITICAL: "CRITICAL",
    HIGH: "HIGH",
    MEDIUM: "MEDIUM",
    LOW: "LOW",
    INFO: "INFO",
  },
}));

import type { AuditDomain } from "@/generated/prisma";
import { log } from "@/lib/logger";
import { findingIdentity, parseAuditResult } from "@/lib/audit/parser";

// The mocked `@/generated/prisma` above only stubs `FindingSeverity` —
// `AuditDomain` is imported type-only, so this is the real enum string token
// cast to satisfy `opts.allowedCategories` (= allowedCategoriesFor(domain)).
const ERROR_HANDLING_CATEGORIES = ["ERROR_HANDLING"] as unknown as readonly AuditDomain[];

// --- LEGACY FORMAT ---
describe("parseAuditResult — legacy format", () => {
  it("extracts grade from markdown", () => {
    const md = `# Security Audit Report\n\n## Grade: B\n\n## Score: 82\n\nSome content.`;
    const result = parseAuditResult(md);
    expect(result.grade).toBe("B");
    expect(result.score).toBe(82);
  });

  it("handles lowercase grade", () => {
    const md = `## Grade: c\n`;
    const result = parseAuditResult(md);
    expect(result.grade).toBe("C");
  });

  it("returns null grade when not found", () => {
    const md = `# Report\n\nNo grade here.`;
    const result = parseAuditResult(md);
    expect(result.grade).toBeNull();
    expect(result.score).toBeNull();
  });

  it("parses a single finding", () => {
    const md = `## Grade: A

### [CRITICAL] — SQL Injection in login
- **Category**: Security
- **File**: src/auth.ts (line 42)
- **Description**: User input passed directly to query
- **Suggestion**: Use parameterized queries
`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      severity: "CRITICAL",
      title: "SQL Injection in login",
      category: "Security",
      filePath: "src/auth.ts",
      lineNumber: 42,
      description: "User input passed directly to query",
      suggestion: "Use parameterized queries",
      findingRef: null,
    });
  });

  it("parses multiple findings", () => {
    const md = `## Grade: C

### [HIGH] — Missing auth check
- **Category**: Auth
- **Description**: No session verification

### [LOW] — Console.log left in code
- **Category**: Quality
- **Description**: Debug logging in production
`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].severity).toBe("HIGH");
    expect(result.findings[1].severity).toBe("LOW");
  });

  it("parses finding with code snippet", () => {
    const md = `## Grade: B

### [MEDIUM] — Hardcoded secret
- **Category**: Security
- **File**: src/config.ts
- **Description**: API key in source
\`\`\`
const API_KEY = "sk-1234";
\`\`\`
- **Suggestion**: Use environment variable
`;
    const result = parseAuditResult(md);
    expect(result.findings[0].codeSnippet).toBe(
      'const API_KEY = "sk-1234";'
    );
  });

  it("handles finding without file path", () => {
    const md = `## Grade: A

### [INFO] — Consider adding types
- **Category**: TypeScript
- **Description**: Some variables lack explicit types
`;
    const result = parseAuditResult(md);
    expect(result.findings[0].filePath).toBeNull();
    expect(result.findings[0].lineNumber).toBeNull();
  });

  it("handles empty markdown", () => {
    const result = parseAuditResult("");
    expect(result.grade).toBeNull();
    expect(result.score).toBeNull();
    expect(result.findings).toHaveLength(0);
  });

  it("handles file without line number", () => {
    const md = `### [HIGH] — Issue
- **File**: src/foo.ts
- **Description**: Something wrong
`;
    const result = parseAuditResult(md);
    expect(result.findings[0].filePath).toBe("src/foo.ts");
    expect(result.findings[0].lineNumber).toBeNull();
  });

  it("handles dash variants in finding header", () => {
    const md = `### CRITICAL — Using em dash\n- **Description**: Test`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);

    const md2 = `### HIGH – Using en dash\n- **Description**: Test2`;
    const result2 = parseAuditResult(md2);
    expect(result2.findings).toHaveLength(1);
  });

  it("returns null severityCounts and comparisonCounts in legacy format", () => {
    const md = `## Grade: B\n### [HIGH] — Issue\n- **Description**: Test`;
    const result = parseAuditResult(md);
    expect(result.severityCounts).toBeNull();
    expect(result.comparisonCounts).toBeNull();
  });
});

// --- NEW FORMAT ---
describe("parseAuditResult — new format (YAML frontmatter)", () => {
  const newFormatMd = `---
grade: B+
---
# Security Audit Report

## Executive Summary
| Severity | Count |
| CRITICAL | 0 |
| HIGH | 2 |
| MEDIUM | 3 |
| LOW | 1 |
| INFO | 0 |
| Total | 6 |

## Previous Audit Comparison
| RESOLVED | 1 | STILL OPEN | 4 | NEW | 1 | REGRESSION | 0 |

### H-01: Missing rate limiting on auth endpoints
**File:** src/app/api/auth/route.ts (line 12)
**Risk:** Brute force attacks possible
**Suggestion:** Add rate limiting middleware

### M-01: Hardcoded timeout values
**File:** src/lib/client.ts (line 45)
**Risk:** Not configurable per environment
**Suggestion:** Move to env variables
`;

  it("parses grade from YAML frontmatter", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.grade).toBe("B+");
    expect(result.score).toBe(88); // derived from grade
  });

  it("parses finding IDs (findingRef)", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].findingRef).toBe("H-01");
    expect(result.findings[1].findingRef).toBe("M-01");
  });

  it("parses finding severity from ID prefix", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.findings[0].severity).toBe("HIGH");
    expect(result.findings[1].severity).toBe("MEDIUM");
  });

  it("parses finding titles", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.findings[0].title).toBe("Missing rate limiting on auth endpoints");
    expect(result.findings[1].title).toBe("Hardcoded timeout values");
  });

  it("parses severity counts from Executive Summary table", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.severityCounts).toEqual({
      CRITICAL: 0,
      HIGH: 2,
      MEDIUM: 3,
      LOW: 1,
      INFO: 0,
    });
  });

  it("parses Previous Audit Comparison", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.comparisonCounts).toEqual({
      RESOLVED: 1,
      STILL_OPEN: 4,
      NEW: 1,
      REGRESSION: 0,
    });
  });

  it("parses a Summary section up to the next heading", () => {
    const md = `---
grade: B
---

## Summary

Foo bar.

### C-01: Critical issue
**Risk:** Bad
`;
    const result = parseAuditResult(md);
    expect(result.summary).toBe("Foo bar.");
  });

  it("returns null when Summary is missing", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.summary).toBeNull();
  });

  it("preserves multi-paragraph Summary content", () => {
    const md = `---
grade: B
---

## Summary

First paragraph.

Second paragraph.

### H-01: Missing rate limiting
**Risk:** Bad
`;
    const result = parseAuditResult(md);
    expect(result.summary).toBe("First paragraph.\n\nSecond paragraph.");
  });

  it("stops Summary extraction at the next heading", () => {
    const md = `---
grade: B
---

## Summary

Alpha.

## Executive Summary
| Severity | Count |
| HIGH | 1 |

### H-01: Missing rate limiting
**Risk:** Bad
`;
    const result = parseAuditResult(md);
    expect(result.summary).toBe("Alpha.");
    expect(result.severityCounts).toEqual({
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 0,
      LOW: 0,
      INFO: 0,
    });
  });

  it("parses file paths and line numbers", () => {
    const result = parseAuditResult(newFormatMd);
    expect(result.findings[0].filePath).toBe("src/app/api/auth/route.ts");
    expect(result.findings[0].lineNumber).toBe(12);
  });

  it("parses Remediation as the finding suggestion", () => {
    const md = `---\ngrade: B\n---\n\n### H-01: Missing rate limiting\n**Risk:** Brute force attacks possible\n**Remediation:** Add rate limiting middleware\n`;
    const result = parseAuditResult(md);
    expect(result.findings[0].suggestion).toBe("Add rate limiting middleware");
  });

  it("does not parse numbered remediation lists as duplicate findings", () => {
    const md = `---\ngrade: B\n---\n\n### H-01: Missing rate limiting\n**Risk:** Brute force attacks possible\n**Remediation:**\n1. **H-01** Add rate limiting middleware\n2. **M-02** Add integration tests\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].findingRef).toBe("H-01");
  });

  it("cleans file paths and ignores pseudo-path scopes", () => {
    const md = `---\ngrade: B\n---\n\n### H-01: Bad route\n**File:** \`src/app/api/foo/route.ts:42\`,\n**Risk:** Risk\n\n### M-01: Repeated issue\n**File:** Multiple\n**Risk:** Risk\n`;
    const result = parseAuditResult(md);
    expect(result.findings[0].filePath).toBe("src/app/api/foo/route.ts");
    expect(result.findings[0].lineNumber).toBe(42);
    expect(result.findings[1].filePath).toBeNull();
  });

  it("handles Critical (C-01) and Low (L-01) prefixes", () => {
    const md = `---\ngrade: D+\n---\n\n### C-01: Critical issue\n**Risk:** Very bad\n\n### L-01: Minor issue\n**Risk:** Small\n`;
    const result = parseAuditResult(md);
    expect(result.findings[0].severity).toBe("CRITICAL");
    expect(result.findings[0].findingRef).toBe("C-01");
    expect(result.findings[1].severity).toBe("LOW");
    expect(result.findings[1].findingRef).toBe("L-01");
  });

  it("handles extended grade scale in frontmatter", () => {
    const md = `---\ngrade: A++\n---\n# Report\n`;
    const result = parseAuditResult(md);
    expect(result.grade).toBe("A++");
  });

  it("parses #### (h4) finding headers", () => {
    const md = `---\ngrade: C\n---\n\n#### C-01: Hardcoded credentials\n**Risk:** Bad\n\n#### H-02: Missing timeout\n**Risk:** Hangs\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].findingRef).toBe("C-01");
    expect(result.findings[1].findingRef).toBe("H-02");
  });

  it("parses finding headers with middle-dot (·) separator", () => {
    const md = `---\ngrade: C\n---\n\n### C-01 · First finding\n**Risk:** Bad\n\n### H-01 · Second finding\n**Risk:** Bad\n\n### M-01 · Third finding\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(3);
    expect(result.findings[0].findingRef).toBe("C-01");
    expect(result.findings[0].title).toBe("First finding");
    expect(result.findings[1].findingRef).toBe("H-01");
    expect(result.findings[2].findingRef).toBe("M-01");
  });

  it("parses finding headers with a tag between ID and separator (e.g. `### H-02 (REGRESSION): ...`)", () => {
    const md = `---\ngrade: B\n---\n\n### H-02 (REGRESSION): Regressed finding\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].findingRef).toBe("H-02");
    expect(result.findings[0].title).toBe("Regressed finding");
  });

  it("parses finding headers with em-dash separator instead of colon", () => {
    const md = `---\ngrade: B\n---\n\n#### H-01 — First finding\n**Risk:** Bad\n\n### M-01 — Second finding\n**Risk:** Confusing\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].findingRef).toBe("H-01");
    expect(result.findings[0].title).toBe("First finding");
    expect(result.findings[1].findingRef).toBe("M-01");
  });

  it("strips bracket wrappers from File field (`[src/foo.ts]` shape)", () => {
    const md = `---\ngrade: B\n---\n\n### H-01: Bracket-wrapped path\n**File:** [src/app/api/foo/route.ts]\n**Risk:** Bad\n\n### H-02: Bracket-wrapped path with line\n**File:** [src/lib/bar.ts:42]\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].filePath).toBe("src/app/api/foo/route.ts");
    expect(result.findings[1].filePath).toBe("src/lib/bar.ts");
    expect(result.findings[1].lineNumber).toBe(42);
  });

  it("strips angle-bracket and quote wrappers from File field", () => {
    const md = `---\ngrade: B\n---\n\n### H-01: Angle-wrapped\n**File:** <src/lib/a.ts>\n**Risk:** Bad\n\n### H-02: Quote-wrapped\n**File:** "src/lib/b.ts"\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings[0].filePath).toBe("src/lib/a.ts");
    expect(result.findings[1].filePath).toBe("src/lib/b.ts");
  });

  it("rejects scope descriptions like 'Multiple cron files' as File values", () => {
    const md = `---\ngrade: B\n---\n\n### H-01: Cross-cutting issue\n**File:** Multiple cron files\n**Risk:** Bad\n\n### H-02: Another cross-cutting\n**File:** All five rate-limiter files\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].filePath).toBeNull();
    expect(result.findings[1].filePath).toBeNull();
  });

  it("keeps dotfiles and configs as valid paths", () => {
    const md = `---\ngrade: B\n---\n\n### M-01: Lint config\n**File:** .eslintrc.json\n**Risk:** Bad\n\n### M-02: Git ignore\n**File:** .gitignore\n**Risk:** Bad\n\n### M-03: Package json\n**File:** package.json\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings[0].filePath).toBe(".eslintrc.json");
    expect(result.findings[1].filePath).toBe(".gitignore");
    expect(result.findings[2].filePath).toBe("package.json");
  });

  it("skips entries inside `## Info Observations` / `## Positive Observations` sections", () => {
    const md = `---\ngrade: B\n---\n\n## Findings\n\n### H-01: Real issue\n**Risk:** Bad\n\n## Info Observations\n\n**I-01 — Thing X is centralized:**\nThis is positive.\n\n**I-02 — Thing Y is correctly implemented:**\nAlso positive.\n\n## Acknowledged Accepted Risks\n\n### AR-001: A real accepted risk\n`;
    const result = parseAuditResult(md);
    // Only H-01 should be picked up — I-01/I-02 are positives, AR-001 doesn't match finding-id pattern
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].findingRef).toBe("H-01");
  });

  it("skips `## Strengths` and `## Positive Findings` headers", () => {
    const md = `---\ngrade: A\n---\n\n## Strengths\n\n**I-01 — Test coverage is excellent:**\nGood stuff.\n\n## Positive Findings\n\n**I-02 — Logging is consistent:**\nMore good stuff.\n\n## Findings\n\n### M-01: A real medium issue\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].findingRef).toBe("M-01");
  });

  it("ends positive section at the next non-positive heading", () => {
    const md = `---\ngrade: B\n---\n\n## Info Observations\n\n**I-01 — Positive thing:**\nSkip me.\n\n## Findings\n\n### H-01: After positives\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].findingRef).toBe("H-01");
  });

  it("skips rambling preamble before YAML frontmatter (claude CLI stream-of-consciousness)", () => {
    const md = `Let me write the report now. Writing now.

\`\`\`markdown
docs/path/report.md
\`\`\`

Creating the file:

\`\`\`
---
audit_id: FAKE
grade: F
---
\`\`\`

OK now writing for real:

<system-reminder>
Some leaked harness message.
</system-reminder>

---
audit_id: REAL-REPORT-2026-01-01
domain: SECURITY
grade: B+
---

# Real Report

### H-01: First real finding
**File:** \`src/a.ts\`
**Risk:** Bad

### M-01: Second real finding
**File:** \`src/b.ts\`
**Risk:** OK
`;
    const result = parseAuditResult(md);
    expect(result.grade).toBe("B+");
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].findingRef).toBe("H-01");
    expect(result.findings[1].findingRef).toBe("M-01");
  });

  it("skips preamble that wraps the report in ```markdown fence after rambling", () => {
    const md = `I'll output the report below.

\`\`\`markdown
fake preamble fence
\`\`\`

Let me try again:

\`\`\`markdown
---
audit_id: REAL-REPORT-2026
grade: A-
---

### H-01: First finding
**File:** \`src/a.ts\`
**Risk:** Bad
\`\`\`
`;
    const result = parseAuditResult(md);
    expect(result.grade).toBe("A-");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].findingRef).toBe("H-01");
  });

  it("falls back to inline backtick path in description when File line is missing", () => {
    const md = `---\ngrade: C\n---\n\n### H-01: Issue without explicit File\n**Risk:** The function in \`src/lib/auth.ts:42\` does not validate input correctly.\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].filePath).toBe("src/lib/auth.ts");
    expect(result.findings[0].lineNumber).toBe(42);
  });

  it("does not fallback-extract a non-file inline code span", () => {
    const md = `---\ngrade: C\n---\n\n### H-01: Generic prose finding\n**Risk:** The behavior described uses \`process.env\` extensively without validation.\n`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].filePath).toBeNull();
  });

  it("recovers descriptions when frontmatter is wrapped in a bare ``` fence and the body uses **Details:** (claude CLI drift)", () => {
    const md = [
      "```",
      "---",
      "grade: B",
      "score: 85",
      "---",
      "```",
      "",
      "# VibeAudit — Security Audit Report",
      "",
      "## Executive Summary",
      "",
      "| Severity | Count |",
      "|----------|-------|",
      "| HIGH | 1 |",
      "| MEDIUM | 1 |",
      "",
      "## Findings",
      "",
      "### H-01: Queue job signing disabled by default",
      "",
      "**File:** `src/lib/env.ts:40`",
      "",
      "**Risk:** HIGH",
      "",
      "**Details:**",
      "",
      "`QUEUE_SIGNING_ENFORCE` defaults to `false`. When disabled, unsigned jobs run.",
      "",
      "```typescript",
      "QUEUE_SIGNING_ENFORCE: booleanFromEnv(false),",
      "```",
      "",
      "This lets an attacker inject arbitrary jobs.",
      "",
      "**Remediation:**",
      "",
      "Add a superRefine check that rejects the disabled default in production.",
      "",
      "### M-01: Infrastructure details committed to repository",
      "",
      "**File:** `deploy.config.json`",
      "",
      "**Risk:** MEDIUM",
      "",
      "**Details:**",
      "",
      "The committed config exposes the server IP and open ports.",
      "",
      "**Remediation:**",
      "",
      "Move infrastructure config out of the repository.",
    ].join("\n");

    const result = parseAuditResult(md);

    // 1. Frontmatter inside the bare fence must still be recognised.
    expect(result.grade).toBe("B");
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((f) => f.findingRef)).toEqual(["H-01", "M-01"]);

    // 2. Severity comes from the ID prefix, not the `**Risk:** HIGH` line.
    expect(result.findings[0].severity).toBe("HIGH");
    expect(result.findings[1].severity).toBe("MEDIUM");

    // 3. `**Details:**` multi-line body becomes the description — NOT the bare
    //    severity word from `**Risk:** HIGH`.
    expect(result.findings[0].description).not.toBe("HIGH");
    expect(result.findings[0].description).toContain("defaults to `false`");
    expect(result.findings[0].description).toContain(
      "This lets an attacker inject arbitrary jobs."
    );
    expect(result.findings[1].description).toContain("exposes the server IP");

    // 4. Code inside Details is captured separately, not inlined into the prose.
    expect(result.findings[0].codeSnippet).toContain("booleanFromEnv");
    expect(result.findings[0].description).not.toContain("booleanFromEnv");

    // 5. Remediation still maps to suggestion.
    expect(result.findings[0].suggestion).toContain("superRefine check");
  });

  it("unwraps ```markdown fence that wraps the entire report (claude CLI behaviour)", () => {
    const md = `I have all the information I need. Writing the report now.

\`\`\`markdown
---
grade: B+
---
# Audit Report

## Findings

### H-01: First issue
**File:** \`src/a.ts\`
**Risk:** Bad

\`\`\`typescript
const broken = true;
\`\`\`

### M-01: Second issue
**File:** \`src/b.ts\`
**Risk:** Mediocre

\`\`\`
bare snippet without language
\`\`\`

### L-01: Third issue
**Risk:** Minor
\`\`\`
`;
    const result = parseAuditResult(md);
    expect(result.grade).toBe("B+");
    expect(result.findings).toHaveLength(3);
    expect(result.findings.map((f) => f.findingRef)).toEqual([
      "H-01",
      "M-01",
      "L-01",
    ]);
  });

  // Regression: `hasYamlFrontmatter` required a literal
  // `grade:` line, but the mandated AUDIT_OUTPUT_FORMAT frontmatter emits only
  // `domain:` (no grade field at all in the new format). Reports that comply
  // with the new format fell through to the legacy path, which disables the
  // `**Risk:**` -> description fallback and silently drops every finding
  // description that only has a `**Risk:**` field.
  it("detects new format from `domain:` frontmatter alone (no `grade:` key) and keeps Risk-only descriptions", () => {
    const md = `---
domain: ERROR_HANDLING
---

### H-01: Missing rate limiting on auth endpoints
**File:** src/app/api/auth/route.ts (line 12)
**Risk:** Brute force attacks possible
`;
    const result = parseAuditResult(md);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].description).toBe("Brute force attacks possible");
  });
});

// --- CATEGORY VALIDATION ---
describe("parseAuditResult — Category validation", () => {
  it("keeps a Category value that is in the allowed category list", () => {
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Missing rate limiting\n**Category:** ERROR_HANDLING\n**Risk:** Bad\n`;
    const result = parseAuditResult(md, { allowedCategories: ERROR_HANDLING_CATEGORIES });
    expect(result.findings[0].category).toBe("ERROR_HANDLING");
  });

  it("defaults to General and warns when Category is a different domain (fence enforcement)", () => {
    vi.mocked(log.warn).mockClear();
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Cross-domain category\n**Category:** SECURITY\n**Risk:** Bad\n`;
    const result = parseAuditResult(md, { allowedCategories: ERROR_HANDLING_CATEGORIES });
    expect(result.findings[0].category).toBe("General");
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("not an allowed sub-tag"),
      expect.objectContaining({ rawValue: "SECURITY" })
    );
  });

  it("defaults to General and warns when Category is missing", () => {
    vi.mocked(log.warn).mockClear();
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: No category emitted\n**Risk:** Bad\n`;
    const result = parseAuditResult(md, { allowedCategories: ERROR_HANDLING_CATEGORIES });
    expect(result.findings[0].category).toBe("General");
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("missing a Category field"),
      expect.anything()
    );
  });

  it("passes the raw Category value through untouched when opts is omitted (backward-compat scripts)", () => {
    vi.mocked(log.warn).mockClear();
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Legacy caller with no domain context\n**Category:** SomeLegacyFreeText\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.findings[0].category).toBe("SomeLegacyFreeText");
    // No Category-related warning — the only warn call here (if any) is the
    // unrelated "no ## Coverage section" one, since this fixture has none.
    const categoryWarnings = vi
      .mocked(log.warn)
      .mock.calls.filter(([message]) => String(message).includes("Category"));
    expect(categoryWarnings).toHaveLength(0);
  });

  it("is case-insensitive against the allowed list and normalizes to the canonical enum casing", () => {
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Lowercase category from model\n**Category:** error_handling\n**Risk:** Bad\n`;
    const result = parseAuditResult(md, { allowedCategories: ERROR_HANDLING_CATEGORIES });
    expect(result.findings[0].category).toBe("ERROR_HANDLING");
  });

  // The warning carries text the model wrote, so it can hold a long line or a
  // secret of the audited repo.
  const loggedCategory = (category: string) => {
    vi.mocked(log.warn).mockClear();
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Odd category\n**Category:** ${category}\n**Risk:** Bad\n`;
    const result = parseAuditResult(md, { allowedCategories: ERROR_HANDLING_CATEGORIES });
    expect(result.findings[0].category).toBe("General");
    const call = vi
      .mocked(log.warn)
      .mock.calls.find(([message]) => String(message).includes("not an allowed sub-tag"));
    return (call?.[1] as { rawValue: string }).rawValue;
  };

  it("cuts a 100 KiB Category line to 500 characters in the warning", () => {
    const logged = loggedCategory("x".repeat(100 * 1024));
    expect(logged).toHaveLength(500);
    expect(logged).toBe("x".repeat(500));
  });

  it("masks a secret that starts at character 490 of the Category, before the cut", () => {
    const head = "x".repeat(489) + " ";
    const secret = "sk-testAbCdEfGhIjKlMnOpQrStUvWxYz";

    // The mask itself is cut, not the secret: no character of its body is left.
    expect(loggedCategory(`${head}${secret} ${"y".repeat(1_000)}`)).toBe(`${head}sk-***REDA`);
  });

  it("scrubs an email whose domain falls outside the Category preview", () => {
    const head = "x".repeat(489) + " ";
    expect(loggedCategory(`${head}sensitivevalue@example.net`)).toBe(`${head}s***e@exam`);
  });

  it("masks the entire Bearer token in a Category when it contains an API key", () => {
    expect(loggedCategory("Bearer sk-fake.privatepart")).toBe("Bearer ***REDACTED***");
  });
});

// --- INLINE GRADE ---
describe("parseAuditResult — inline grade", () => {
  it.each([
    ["**Grad: B+**", "B+"],
    ["Grade: A-", "A-"],
    ["**Grade**: C", "C"],
    ["Grade: **D+**", "D+"],
    ["Grade:  ** A++ **", "A++"],
    ["Grade :: *F*", "F"],
  ])("reads the grade of %j", (line, grade) => {
    expect(parseAuditResult(`# Report\n\n${line}\n`).grade).toBe(grade);
  });

  it.each([
    ["spaces", " "],
    ["colons", ":"],
  ])("reads past a Grade label with 64 KiB of %s and no grade in under 100 ms", (_name, char) => {
    const md = `# Report\n\nGrade${char.repeat(64 * 1024)}x\n`;

    const started = performance.now();
    const result = parseAuditResult(md);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(100);
    expect(result.grade).toBeNull();
  });
});

// --- COVERAGE SECTION WIRING ---
// Full parseCoverageSection coverage lives in tests/unit/lib/audit/coverage-parse.test.ts;
// this just proves parseAuditResult wires the result onto ParsedResult.coverage.
describe("parseAuditResult — coverage field", () => {
  it("populates `coverage` from a well-formed ## Coverage section", () => {
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Issue\n**Risk:** Bad\n\n## Coverage\n1. Failure Handling: covered — findings: H-01\n2. Test Suite Adequacy: covered — clean\n`;
    const result = parseAuditResult(md);
    expect(result.coverage).toEqual({
      sections: [
        { title: "Failure Handling", status: "covered_findings", findingRefs: ["H-01"] },
        { title: "Test Suite Adequacy", status: "covered_clean" },
      ],
    });
  });

  it("is null when there is no ## Coverage section, without affecting the rest of parsing", () => {
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Issue\n**Risk:** Bad\n`;
    const result = parseAuditResult(md);
    expect(result.coverage).toBeNull();
    expect(result.findings).toHaveLength(1);
  });

  it("is null when the ## Coverage section is malformed (no line matches the mandated states), without affecting the rest of parsing", () => {
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Issue\n**Risk:** Bad\n\n## Coverage\nThis is free-form prose that does not follow the covered/not-covered format.\n`;
    const result = parseAuditResult(md);
    expect(result.coverage).toBeNull();
    expect(result.grade).toBeNull();
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].description).toBe("Bad");
  });

  // The finding loop reads the Coverage lines too: the last finding stays open
  // until the end of the report.
  it.each([
    ["spaces", " ".repeat(64 * 1024)],
    ["colons", ":".repeat(64 * 1024)],
    ["spaces inside a line", `Section${" ".repeat(64 * 1024)}x`],
  ])("parses a whole report with 64 KiB of %s after ## Coverage in under 100 ms", (_name, body) => {
    const md = `---\ndomain: ERROR_HANDLING\n---\n\n### H-01: Issue\n**Risk:** Bad\n\n## Coverage\n${body}\n1. Failure Handling: covered — clean\n`;

    const started = performance.now();
    const result = parseAuditResult(md);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(100);
    expect(result.findings).toHaveLength(1);
    expect(result.coverage).toEqual({
      sections: [{ title: "Failure Handling", status: "covered_clean" }],
    });
  });
});

// --- FENCED BLOCKS AND THE MARKDOWN WRAPPER ---
describe("parseAuditResult — fenced blocks and the Markdown wrapper", () => {
  const FRONTMATTER = ["---", "domain: CODE_QUALITY", "---", ""];
  const COVERAGE = ["## Coverage", "1. Naming: covered — clean"];

  const finding = (ref: string, ...body: string[]) => [
    `### ${ref}: Title of ${ref}`,
    `**File:** \`src/${ref.toLowerCase()}.ts\``,
    `**Risk:** Risk of ${ref}`,
    ...body,
    "",
  ];
  const block = (open: string, body: string[], close: string) => [open, ...body, close];
  const tsBlock = block("```ts", ["const sample = 1;"], "```");
  // A quoted report: each line of it looks like a part of the real one.
  const QUOTED_REPORT = [
    "# Sample report",
    "### H-99: Sample finding",
    "**File:** `src/sample.ts`",
    "## Strengths",
  ];
  const parse = (...parts: string[][]) => parseAuditResult(parts.flat().join("\n"));
  const refs = (result: ReturnType<typeof parseAuditResult>) =>
    result.findings.map((f) => f.findingRef);

  it("imports the findings before and after an md example in an unwrapped report", () => {
    const result = parse(
      FRONTMATTER,
      ["# Code Quality Audit", ""],
      finding("H-01", ...tsBlock),
      finding("H-02", ...block("```md", QUOTED_REPORT, "```")),
      finding("M-01", ...tsBlock),
      finding("L-01"),
      COVERAGE
    );

    expect(refs(result)).toEqual(["H-01", "H-02", "M-01", "L-01"]);
    expect(result.findings[1].codeSnippet).toBe(QUOTED_REPORT.join("\n"));
    expect(result.findings[2].description).toBe("Risk of M-01");
    expect(result.coverage?.sections).toHaveLength(1);
  });

  it("imports every finding when the md example is in the last finding of a report with no frontmatter", () => {
    const result = parse(
      ["# Code Quality Audit", ""],
      finding("H-01", ...tsBlock),
      finding("H-02", ...block("```markdown", QUOTED_REPORT, "```"))
    );

    expect(refs(result)).toEqual(["H-01", "H-02"]);
  });

  it("keeps an md example closed inside a legacy report", () => {
    const result = parse(
      ["## Grade: B", "", "### [HIGH] — First", "- **Description**: One"],
      block("```md", QUOTED_REPORT, "```"),
      ["", "### [LOW] — Second", "- **Description**: Two"]
    );

    expect(result.grade).toBe("B");
    expect(result.findings.map((f) => f.title)).toEqual(["First", "Second"]);
  });

  it("imports exactly the real findings of a wrapped report with examples inside and headings after the last one", () => {
    const result = parse(
      ["I have what I need. Writing the report.", "", "```markdown"],
      FRONTMATTER,
      ["# Code Quality Audit", ""],
      finding("H-01", ...tsBlock),
      finding("H-02", ...block("```md", QUOTED_REPORT, "```")),
      finding("M-01", ...block("```", ["plain output"], "```")),
      finding("L-01"),
      COVERAGE,
      ["```", "", "Tell me if you want a shorter version."]
    );

    expect(refs(result)).toEqual(["H-01", "H-02", "M-01", "L-01"]);
    expect(result.findings[1].codeSnippet).toBe(QUOTED_REPORT.join("\n"));
    expect(result.findings[2].codeSnippet).toBe("plain output");
    expect(result.coverage?.sections).toHaveLength(1);
  });

  it("removes a wrapper of four backticks or tildes that closes on the same character", () => {
    for (const fence of ["````", "~~~"]) {
      const result = parse(
        [`${fence}markdown`],
        FRONTMATTER,
        finding("H-01", ...tsBlock),
        finding("H-02"),
        [fence]
      );
      expect(refs(result)).toEqual(["H-01", "H-02"]);
    }
  });

  it("removes the wrapper of a legacy report after a prose preamble", () => {
    const result = parse(
      ["Here is the report.", "", "```markdown", "## Grade: B", ""],
      ["### [HIGH] — First", "- **Description**: One"],
      tsBlock,
      ["", "### [LOW] — Second", "- **Description**: Two", "```"]
    );

    expect(result.grade).toBe("B");
    expect(result.findings.map((f) => f.title)).toEqual(["First", "Second"]);
  });

  it("finds a wrapped report under a preamble that has headings of its own", () => {
    const result = parse(
      ["# Plan", "", "## Next", "Write the report.", "", "```markdown"],
      FRONTMATTER,
      finding("H-01", ...tsBlock),
      finding("H-02"),
      ["```"]
    );

    expect(refs(result)).toEqual(["H-01", "H-02"]);
  });

  it("does not take an md example in the preamble prose as the wrapper", () => {
    const example = block("```markdown", ["---", "domain: SAMPLE", "grade: F", "---", ...QUOTED_REPORT], "```");
    const report = [
      ...finding("H-01", ...tsBlock),
      ...finding("H-02", ...tsBlock),
    ];

    const contract = parse(
      ["I will use this shape:", ""],
      example,
      ["", "---", "domain: CODE_QUALITY", "grade: B", "---", ""],
      report
    );
    expect(refs(contract)).toEqual(["H-01", "H-02"]);
    expect(contract.grade).toBe("B");

    const titleOnly = parse(
      ["I will use this shape:", ""],
      block("```markdown", ["### H-99: Sample finding", "**Risk:** Sample"], "```"),
      ["", "# Code Quality Audit", ""],
      report
    );
    expect(refs(titleOnly)).toEqual(["H-01", "H-02"]);
  });

  it("does not take an md example above compact findings as the wrapper", () => {
    const result = parse(
      block("```markdown", ["# Example report", "**H-09:** Example issue in `src/sample.ts`"], "```"),
      ["", "**H-01:** Real issue in `src/a.ts`", "**H-02:** Other issue in `src/b.ts`"]
    );

    expect(result.findings.map((f) => [f.findingRef, f.filePath])).toEqual([
      ["H-01", "src/a.ts"],
      ["H-02", "src/b.ts"],
    ]);
    expect(result.diagnostic.unimportedRefs).toEqual(["H-09"]);
  });

  it.each([
    ["legacy", "# Plan", ["## Grade: B", "", "### [HIGH] — Real issue", "**File:** `src/a.ts`"]],
    ["contract", "# Plan", ["## Grade: B", "", "### H-01: Real issue", "**File:** `src/a.ts`"]],
    ["compact", "## Plan", ["# Audit", "", "**H-01:** Real issue", "**File:** `src/a.ts`"]],
    ["contract, with blocks inside", "# Plan", ["# Audit", "", ...tsBlock, "### H-01: Real issue", "**File:** `src/a.ts`"]],
  ])("finds a wrapped %s report with no frontmatter under a prose heading", (_form, heading, body) => {
    const result = parse([heading, "", "I will write the report now.", ""], block("```markdown", body, "```"));

    expect(result.findings.map((f) => [f.title, f.filePath])).toEqual([["Real issue", "src/a.ts"]]);
  });

  it.each([
    ["a grade", ["## Grade: A"]],
    ["a score", ["## Score: 95"]],
    ["a summary", ["## Summary", "No problem found."]],
    ["a severity table", ["| Severity | Count |", "| HIGH | 0 |"]],
    ["a Coverage section", COVERAGE],
    ["a compact finding", ["**M-01:** Real issue in `src/a.ts`"]],
  ])("keeps an md example closed under a report that has %s", (_name, content) => {
    const result = parse(
      ["# Code Quality Audit", "", ...content, ""],
      block("```markdown", ["# Sample report", "### H-99: Sample finding"], "```")
    );

    expect(refs(result)).not.toContain("H-99");
    expect(result.diagnostic.unimportedRefs).toEqual(["H-99"]);
  });

  describe("an md example that looks like a whole report", () => {
    const sampleBody = ["# Sample report", "### H-99: Sample finding", "**File:** `src/sample.ts`"];
    const example = block("```markdown", sampleBody, "```");
    const withFrontmatter = block("```markdown", ["---", "domain: SAMPLE", "---", ...sampleBody], "```");

    it.each([
      ["a summary", ["## Summary", "No problem found."]],
      ["a grade", ["## Grade: A"]],
      ["a score", ["## Score: 95"]],
      ["a severity table", ["| Severity | Count |", "| HIGH | 0 |"]],
      ["a Coverage section", COVERAGE],
      ["a summary above a code block", ["## Summary", "No problem found.", "", ...tsBlock]],
    ])("stays closed under a report title when %s follows it", (_name, content) => {
      for (const sample of [example, withFrontmatter]) {
        const result = parse(["# Code Quality Audit", ""], sample, ["", ...content]);

        expect(result.findings).toEqual([]);
        expect(result.diagnostic.unimportedRefs).toEqual(["H-99"]);
      }
    });

    it("leaves the summary, the grade and the table below it to the report", () => {
      const result = parse(
        ["# Code Quality Audit", ""],
        example,
        ["", "## Summary", "No problem found.", "", "## Grade: A", ""],
        ["| Severity | Count |", "| HIGH | 0 |"]
      );

      expect(result).toMatchObject({ grade: "A", summary: "No problem found.", findings: [] });
      expect(result.diagnostic.zeroDeclared).toBe(true);
    });

    it.each([
      ["under the report title", ["# Code Quality Audit", ""], []],
      ["in the preamble prose", ["I will use this shape:", ""], ["", "# Code Quality Audit", ""]],
      ["on the first line", [], ["", "# Code Quality Audit", ""]],
    ])("does not hide the findings below it when it stands %s", (_name, above, below) => {
      const plainBlock = block("```", ["plain output"], "```");
      for (const sample of [example, withFrontmatter]) {
        for (const inner of [tsBlock, plainBlock]) {
          const result = parse(above, sample, below, finding("H-01", ...inner), finding("H-02", ...inner));
          expect(refs(result)).toEqual(["H-01", "H-02"]);
        }
      }
    });

    it("does not take the place of the wrapped report below it", () => {
      const result = parse(
        ["I will use this shape:", ""],
        example,
        ["", "The report:", "", "```markdown", "# Code Quality Audit", ""],
        finding("H-01", ...tsBlock),
        finding("H-02"),
        ["```"]
      );

      expect(refs(result)).toEqual(["H-01", "H-02"]);
    });
  });

  it.each([
    ["a summary of the work", ["## Summary", "I found two problems."]],
    ["a severity table", ["| Severity | Count |", "| HIGH | 2 |"]],
    ["a command to run", ["Run the tests:", "", "```bash", "npm test", "```"]],
  ])("removes the wrapper of a report when %s follows it", (_name, outro) => {
    const result = parse(
      ["```markdown"],
      FRONTMATTER,
      finding("H-01", ...tsBlock),
      finding("H-02"),
      ["```", ""],
      outro
    );

    expect(refs(result)).toEqual(["H-01", "H-02"]);
  });

  it("removes a wrapper with a plain block inside, under a prose heading", () => {
    const result = parse(
      ["# Plan", "", "```markdown", "# Code Quality Audit", ""],
      finding("H-01", ...block("```", ["plain output"], "```")),
      finding("H-02", ...tsBlock),
      ["```"]
    );

    expect(refs(result)).toEqual(["H-01", "H-02"]);
    expect(result.findings[0].codeSnippet).toBe("plain output");
  });

  it("does not read a rule above a fenced example as the frontmatter", () => {
    const result = parse(
      ["# Code Quality Audit", ""],
      finding("H-01"),
      ["---", "", ...block("```yaml", ["grade: B"], "```"), ""],
      finding("H-02")
    );

    expect(refs(result)).toEqual(["H-01", "H-02"]);
  });

  it("imports nothing from a wrapper that never closes", () => {
    const result = parse(
      ["```markdown"],
      FRONTMATTER,
      ["| Severity | Count |", "| HIGH | 2 |", ""],
      finding("H-01"),
      finding("H-02"),
      COVERAGE
    );

    expect(result.findings).toEqual([]);
    expect(result.severityCounts).toBeNull();
    expect(result.coverage).toBeNull();
  });

  it("needs the character and the length of the wrapper on its closing line", () => {
    for (const close of ["```", "~~~~"]) {
      const result = parse(["````markdown"], FRONTMATTER, finding("H-01"), [close]);
      expect(result.findings).toEqual([]);
    }
  });

  it("does not cut the report at an inner fence when the wrapper never closes", () => {
    const result = parse(
      ["```markdown"],
      FRONTMATTER,
      finding("H-01", ...tsBlock),
      finding("H-02", ...tsBlock),
      finding("H-03"),
      COVERAGE
    );

    // The inner fence closes the block that the wrapper line opened.
    expect(refs(result)).toEqual(["H-02", "H-03"]);
    expect(result.coverage?.sections).toHaveLength(1);
  });

  it("keeps the findings before an unclosed block and drops the ones after it", () => {
    const report = [
      ...FRONTMATTER,
      ...finding("H-01", ...tsBlock),
      ...finding("H-02", "```ts", "const open = true;"),
      ...finding("M-01"),
    ];

    expect(refs(parse(report))).toEqual(["H-01", "H-02"]);
    // The same holds inside a wrapper: its own closing line is still the last one.
    expect(refs(parse(["```markdown"], report, ["```"]))).toEqual(["H-01", "H-02"]);
  });

  it("keeps the compact findings after the last inner block of a wrapper that never closes", () => {
    const compact = (ref: string, ...body: string[]) => [`**${ref}:** Problem ${ref}`, ...body, ""];
    const result = parse(
      ["```markdown", "# Audit", ""],
      compact("H-01", ...tsBlock),
      compact("H-02", ...tsBlock),
      compact("H-03"),
      compact("M-01")
    );

    // The first inner block closes the wrapper line, so only H-01 is lost, and it shows.
    expect(refs(result)).toEqual(["H-02", "H-03", "M-01"]);
    expect(result.diagnostic.unimportedRefs).toEqual(["H-01"]);
  });

  it.each(["- ", "* ", "+ ", "1. ", "12) ", "  - ", "- 1. "])(
    "opens a block after the list marker `%s`",
    (marker) => {
      const result = parse(
        FRONTMATTER,
        finding("H-01", `${marker}\`\`\`ts`, "### H-99: Not a finding", `${marker}\`\`\``, "  ```"),
        finding("H-02"),
        ["## Coverage", "1. Naming: covered — clean"]
      );

      expect(refs(result)).toEqual(["H-01", "H-02"]);
      expect(result.diagnostic).toMatchObject({ unimportedRefs: ["H-99"], endsWithCoverage: true });
    }
  );

  it.each([
    ["tildes", "~~~md", "~~~", QUOTED_REPORT],
    ["tildes around backticks", "~~~", "~~~", ["```", ...QUOTED_REPORT]],
    ["four backticks around three", "````md", "````", ["```ts", "x", "```", ...QUOTED_REPORT]],
    ["a longer closing line", "```", "`````", QUOTED_REPORT],
    ["a list indentation", "    ```md", "    ```", QUOTED_REPORT.map((line) => `    ${line}`)],
    ["an indented fence with its content at column 0", "  ```md", "  ```", QUOTED_REPORT],
    ["Windows line endings", "```md\r", "```\r", QUOTED_REPORT],
  ])("reads a block with %s as one block", (_name, open, close, body) => {
    const result = parse(
      FRONTMATTER,
      finding("H-01", "- Example:", ...block(open, body, close)),
      finding("H-02", ...tsBlock),
      finding("M-01")
    );

    expect(refs(result)).toEqual(["H-01", "H-02", "M-01"]);
    expect(result.findings[0].codeSnippet).toBe(body.join("\n"));
    expect(result.findings[1].codeSnippet).toBe("const sample = 1;");
  });

  it("does not open a block on a line with inline code between three backticks", () => {
    const result = parse(
      FRONTMATTER,
      finding("H-01", "```npm test``` runs the suite."),
      finding("H-02")
    );

    expect(refs(result)).toEqual(["H-01", "H-02"]);
  });

  it("does not read a severity table or a Coverage section inside a block", () => {
    const quoted = block(
      "```md",
      ["| Severity | Count |", "| CRITICAL | 7 |", "", "## Coverage", "1. Sample: covered — clean"],
      "```"
    );

    const quotedOnly = parse(FRONTMATTER, finding("H-01", ...quoted));
    expect(quotedOnly.severityCounts).toBeNull();
    expect(quotedOnly.coverage).toBeNull();

    const both = parse(
      FRONTMATTER,
      ["| Severity | Count |", "| HIGH | 1 |", ""],
      finding("H-01", ...quoted),
      ["## Coverage", ...block("```", ["# Sample", "2. Sample: covered — clean"], "```")],
      ["1. Naming: covered — clean"]
    );
    expect(both.severityCounts).toMatchObject({ CRITICAL: 0, HIGH: 1 });
    expect(both.coverage).toEqual({ sections: [{ title: "Naming", status: "covered_clean" }] });
  });

  it.each([
    ["the same opening line", "```ts\n"],
    ["md opening lines", "```md\n# Sample\n"],
    ["openings of growing kinds", "~~~md\n```\n````ts\n"],
    ["frontmatter rules", "```\n```\n---\n"],
    ["one line of backticks", "`"],
    ["one indented line", " "],
  ])("reads 1 MB of %s with no closing line in under 1 s of CPU time", (_name, unit) => {
    const hostile = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
    // No frontmatter: with it, the search for the report start stops at once.
    const md = ["# Audit", ...finding("H-01"), "```markdown", hostile, "~~~~"].join("\n");

    // CPU time, not wall time: on a busy machine the wait for a core alone can
    // pass the limit.
    const started = process.cpuUsage();
    const result = parseAuditResult(md);
    const { user, system } = process.cpuUsage(started);

    expect((user + system) / 1_000).toBeLessThan(1_000);
    expect(refs(result)).toEqual(["H-01"]);
  });
});

// --- FINDING TITLES, DUPLICATES AND THE IMPORT DIAGNOSTIC ---
const REPORT_HEAD = ["---", "domain: CODE_QUALITY", "---", "", "# Code Quality Audit", ""];
const COVERAGE_TAIL = ["## Coverage", "1. Naming: covered — clean"];

const report = (...parts: string[][]) => parseAuditResult(parts.flat().join("\n"));

const contractFinding = (ref: string, title: string, file: string | null, ...body: string[]) => [
  `### ${ref}: ${title}`,
  ...(file ? [`**File:** \`${file}\``] : []),
  `**Risk:** Risk of ${title}`,
  ...body,
  "",
];

const legacyFinding = (severity: string, title: string, file: string) => [
  `### [${severity}] — ${title}`,
  `- **File**: ${file}`,
  `- **Description**: ${severity} text`,
  "",
];

const titles = (result: ReturnType<typeof parseAuditResult>) =>
  result.findings.map((f) => [f.findingRef, f.title]);

// Every title that the parser recognized is a finding or has a counted reason.
const expectAllAccountedFor = ({ findings, diagnostic }: ReturnType<typeof parseAuditResult>) => {
  expect(diagnostic.imported).toBe(findings.length);
  expect(diagnostic.openers).toBe(
    diagnostic.imported +
      diagnostic.exactDuplicates +
      diagnostic.legacyCollapsed +
      diagnostic.skippedPositive
  );
};

describe("parseAuditResult — finding titles", () => {
  it("opens no finding on a CSS class, an ID in prose or a reference in the body", () => {
    const result = report(
      REPORT_HEAD,
      contractFinding(
        "H-01",
        "Panel hides its footer",
        "src/panel.tsx",
        "**Details:**",
        "The panel keeps the height of its content, as M-03 does.",
        "**Related — H-02:** the same container.",
        "The footer stays below the fold.",
        "**Remediation:** Add `min-h-0` to the panel."
      ),
      COVERAGE_TAIL
    );

    expect(titles(result)).toEqual([["H-01", "Panel hides its footer"]]);
    expect(result.findings[0].filePath).toBe("src/panel.tsx");
    expect(result.findings[0].description).toBe(
      [
        "The panel keeps the height of its content, as M-03 does.",
        "**Related — H-02:** the same container.",
        "The footer stays below the fold.",
      ].join("\n")
    );
    expect(result.findings[0].suggestion).toBe("Add `min-h-0` to the panel.");
    expect(result.diagnostic.unimportedRefs).toEqual([]);
    expectAllAccountedFor(result);
  });

  it.each([
    "Category", "File", "Location", "Description", "Details", "Suggestion", "Remediation",
    "Risk", "Impact", "Severity", "Evidence", "Affected", "Reference", "References",
  ])("opens no finding on a line with the %s label", (label) => {
    const line = `**${label}:** The same guard — H-02 needs it too.`;

    for (const opener of ["### H-01: Missing guard", "**H-01:** Missing guard"]) {
      const result = report(["# Audit", "", opener, line, `- ${line}`]);
      expect(titles(result)).toEqual([["H-01", "Missing guard"]]);
      expect(result.diagnostic).toMatchObject({ openers: 1, unimportedRefs: [] });
    }
  });

  it.each([
    "**H-01:** Missing guard in `src/a.ts`",
    "**H-01: Missing guard in `src/a.ts`**",
    "**H-01 — Missing guard** in `src/a.ts`",
    "**H-01** — Missing guard in `src/a.ts`",
    "**H-1:** Missing guard in `src/a.ts`",
    "**🆕 NEW — H-01:** Missing guard in `src/a.ts`",
    "**NEW — H-01:** Missing guard in `src/a.ts`",
    "**🔁 STILL OPEN · H-01:** Missing guard in `src/a.ts`",
    "**♻️ REGRESSION – H-01:** Missing guard in `src/a.ts`",
    "**✅ RESOLVED - H-01:** Missing guard in `src/a.ts`",
  ])("opens a finding on the compact line %s", (line) => {
    const result = report(["# Audit", "", line, "", "**M-01:** Second issue"]);

    expect(titles(result)).toEqual([
      ["H-01", "Missing guard in `src/a.ts`"],
      ["M-01", "Second issue"],
    ]);
    expect(result.findings[0]).toMatchObject({ severity: "HIGH", filePath: "src/a.ts" });
    expect(result.diagnostic).toMatchObject({ openers: 2, unimportedRefs: [] });
    expectAllAccountedFor(result);
  });

  it.each([
    "**Related — H-02:** See the security report",
    "**🔗 Related — H-02:** See the security report",
    "**NEW and related — H-02:** See the security report",
    "**The class min-h-0:** it has no effect here",
    "**H-02a:** not a whole ID",
    "**H-02-old:** not a whole ID",
  ])("keeps the line %s in the body of a compact report", (line) => {
    const result = report(["# Audit", "", "**H-01:** Missing guard", "**Details:**", line, "Last line."]);

    expect(titles(result)).toEqual([["H-01", "Missing guard"]]);
    expect(result.findings[0].description).toBe(`${line}\nLast line.`);
    expect(result.diagnostic.unimportedRefs).toEqual([]);
    expectAllAccountedFor(result);
  });

  it("reads a title only at the start of a line, after at most three spaces", () => {
    for (const title of ["### H-02: Second issue", "### [HIGH] — Second issue"]) {
      const first = title.replace("H-02", "H-01").replace("Second", "First");

      expect(report(["# Audit", "", first, `   ${title}`]).findings).toHaveLength(2);
      for (const line of [`    ${title}`, `Compare with ${title}`]) {
        const result = report(["# Audit", "", first, "**Details:**", line]);
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0].description).toBe(line.trim());
      }
    }
  });

  it("keeps a finding whose indented title comes first or ends a positive section", () => {
    const result = report([
      "Let me write the report.",
      "  ### H-01: First issue",
      "### H-02: Second issue",
      "## Strengths",
      "The naming is consistent.",
      "  ### M-01: Third issue",
    ]);

    expect(result.findings.map((f) => f.findingRef)).toEqual(["H-01", "H-02", "M-01"]);
  });

  it("imports a title with no text under a placeholder title, with its body", () => {
    for (const opener of ["### H-01:", "### H-01: ", "**H-01:**"]) {
      const result = report(["# Audit", "", opener, "**File:** `src/a.ts`", "**Details:** No guard."]);

      expect(titles(result)).toEqual([["H-01", "Untitled finding"]]);
      expect(result.findings[0]).toMatchObject({ filePath: "src/a.ts", description: "No guard." });
      expectAllAccountedFor(result);
    }
  });

  it("keeps a compact line of a report in the contract form in the body, and reports it", () => {
    const line = "**H-02:** the same root cause.";
    const result = report(
      REPORT_HEAD,
      contractFinding(
        "H-01",
        "Missing guard",
        "src/a.ts",
        "**Details:**",
        "First line.",
        line,
        "Last line.",
        "**Remediation:** Add the guard."
      ),
      contractFinding("M-01", "Second issue", "src/b.ts")
    );

    expect(titles(result)).toEqual([
      ["H-01", "Missing guard"],
      ["M-01", "Second issue"],
    ]);
    expect(result.findings[0].description).toBe(`First line.\n${line}\nLast line.`);
    expect(result.findings[0].suggestion).toBe("Add the guard.");
    expect(result.diagnostic).toMatchObject({ openers: 2, imported: 2, unimportedRefs: ["H-02"] });
    expectAllAccountedFor(result);
  });

  it.each([
    ["compact", "**H-02:** Second issue", ["H-02"]],
    ["legacy", "### [HIGH] — Second issue", []],
  ])("does not mix the fields of a %s finding into the one above it", (_form, title, unimported) => {
    const fields = (file: string, category: string, name: string) => [
      `**File:** \`${file}\``,
      `**Category:** ${category}`,
      "**Details:**",
      `${name} details.`,
      `**Remediation:** ${name} fix.`,
      "```ts",
      `${name}();`,
      "```",
    ];
    const result = report(
      REPORT_HEAD,
      ["### H-01: First issue", ...fields("src/a.ts:7", "Naming", "first")],
      [title, ...fields("src/b.ts:9", "Types", "second")]
    );

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      title: "First issue",
      filePath: "src/a.ts",
      lineNumber: 7,
      category: "Naming",
      description: "first details.",
      suggestion: "first fix.",
      codeSnippet: "first();",
    });
    expect(result.diagnostic.unimportedRefs).toEqual(unimported);
  });

  it.each([
    ["compact", "**H-02:** Second issue", ["H-02"]],
    ["legacy", "### [HIGH] — Second issue", []],
  ])("does not give the fields of a %s finding to one above it that lacks them", (_form, title, unimported) => {
    const result = report(
      REPORT_HEAD,
      ["### H-01: First issue", "**Details:** First details.", "", title, "**Risk:** Second risk."],
      ["**File:** `src/b.ts:9`", "**Category:** Types", "**Remediation:** Second fix."],
      ["```ts", "second();", "```", ""],
      ["**M-07:** Third issue", "**Remediation:** Third fix."]
    );

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      title: "First issue",
      description: "First details.",
      filePath: null,
      lineNumber: null,
      category: "General",
      suggestion: null,
      codeSnippet: null,
    });
    expect(result.diagnostic.unimportedRefs).toEqual([...unimported, "M-07"]);
  });

  it.each([
    ["compact", "**H-02:** Second issue"],
    ["legacy", "### [HIGH] — Second issue"],
  ])("does not give the fields of a %s finding with no file to one above it that lacks them", (_form, title) => {
    const fields = [
      "**Category:** Types",
      "**Details:** Second details.",
      "**Remediation:** Second fix.",
      ...["```ts", "second();", "```"],
    ];
    const empty = { category: "General", description: "", suggestion: null, codeSnippet: null };

    for (const above of [[], ["**File:** `src/a.ts`"], ["**File:** `src/a.ts`", ""]]) {
      // From each field on: the first label below the title is not always the same.
      for (let from = 0; from < fields.length; from++) {
        const result = report(REPORT_HEAD, ["### H-01: First issue", ...above, title, ...fields.slice(from)]);
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0]).toMatchObject(empty);
      }
    }

    const result = report(
      REPORT_HEAD,
      ["### H-01: First issue", "**Details:** First details.", "", title, "**Remediation:** Second fix."],
      ["```ts", "second();", "```"]
    );
    expect(result.findings[0]).toMatchObject({ ...empty, description: "First details." });
  });

  it("does not give the category below a second title to a finding that has only a body", () => {
    const result = report(REPORT_HEAD, [
      "### H-01: First issue",
      "**Details:**",
      "First details.",
      "**H-02:** Second issue",
      "**Category:** Types",
      "**Remediation:** Second fix.",
    ]);

    expect(result.findings[0]).toMatchObject({ category: "General", suggestion: null });
  });

  it("keeps the remediation and the snippet below a mention in the body", () => {
    const mention = "**H-02:** the same root cause.";
    for (const details of [["**Details:** First line."], ["**Details:**", "First line.", ""]]) {
      const result = report(
        REPORT_HEAD,
        ["### H-01: Missing guard", ...details, mention],
        ["**Remediation:** Add the guard.", "```ts", "guard();", "```"]
      );

      expect(result.findings[0]).toMatchObject({ suggestion: "Add the guard.", codeSnippet: "guard();" });
      expect(result.diagnostic.unimportedRefs).toEqual(["H-02"]);
    }
  });

  it("does not give the risk or the inline path of a second title to a finding that has neither", () => {
    const risk = report(REPORT_HEAD, [
      "### H-01: First issue",
      "**H-02:** Second issue",
      "**Risk:** Second risk.",
      "**File:** `src/b.ts`",
    ]);
    expect(risk.findings).toHaveLength(1);
    expect(risk.findings[0]).toMatchObject({ description: "", filePath: null });

    const line = "**H-02:** Second issue in `src/b.ts`";
    const inline = report(REPORT_HEAD, ["### H-01: First issue", "**Details:**", "First details.", line]);
    expect(inline.findings).toHaveLength(1);
    expect(inline.findings[0]).toMatchObject({
      description: `First details.\n${line}`,
      filePath: null,
    });
  });

  // One line of 256 000 characters that almost matches a title.
  it.each([
    ["spaces after the hashes", (n: number) => `###${" ".repeat(n)}x`],
    ["digits in the ID", (n: number) => `### H-${"1".repeat(n)}x`],
    ["an open tag", (n: number) => `### H-01 (${"x".repeat(n)}`],
    ["spaces after the tag", (n: number) => `### H-01 (NEW)${" ".repeat(n)}x`],
    ["spaces after the ID", (n: number) => `### H-01:${" ".repeat(n)}\r`],
    ["carriage returns after a compact ID", (n: number) => `**H-01:${"\r".repeat(n)}`],
    ["spaces before a compact ID", (n: number) => `${" ".repeat(n)}**H-x`],
    ["spaces in a status prefix", (n: number) => `**STILL${" ".repeat(n)}OPEN x`],
    ["status prefixes", (n: number) => `**${"NEW — ".repeat(n / 6)}`],
    ["separators after a compact ID", (n: number) => `**H-01 ${": - ".repeat(n / 4)}`],
    ["stars", (n: number) => "*".repeat(n)],
    ["backticks after a compact ID", (n: number) => `**H-01:** ${"`a.b".repeat(n / 4)}`],
    ["brackets in the path of a compact finding", (n: number) => `**H-01:** \`a${"]".repeat(n)}x.ts\``],
    ["quotes in the path of a compact finding", (n: number) => `**H-01:** \`a${"'".repeat(n)}x.ts\``],
    ["commas in the path of a compact finding", (n: number) => `**H-01:** \`a${",".repeat(n)}x.ts\``],
    ["brackets in a File value", (n: number) => `**File:** a${"]".repeat(n)}x`],
    ["spaces after a legacy severity", (n: number) => `### [HIGH]${" ".repeat(n)}x`],
  ])("reads a line of 256 000 characters with %s in under 1 s of CPU time", (_name, build) => {
    const hostile = build(256_000);
    const md = ["# Audit", "**H-01:** First issue", "**Details:**", hostile, "```", hostile, "```"];

    const started = process.cpuUsage();
    const result = report(md);
    const { user, system } = process.cpuUsage(started);

    expect((user + system) / 1_000).toBeLessThan(1_000);
    expect(result.findings[0].findingRef).toBe("H-01");
  });
});

describe("parseAuditResult — duplicate findings", () => {
  it("keeps one of two findings with the same ID, title and file, and counts the other", () => {
    const result = report(
      REPORT_HEAD,
      contractFinding("H-01", "Missing guard", "src/a.ts", "**Remediation:** First."),
      contractFinding("H-01", "missing   GUARD", "src/a.ts", "**Remediation:** Second.")
    );

    expect(titles(result)).toEqual([["H-01", "Missing guard"]]);
    expect(result.findings[0].suggestion).toBe("First.");
    expect(result.diagnostic).toMatchObject({
      openers: 2,
      imported: 1,
      exactDuplicates: 1,
      legacyCollapsed: 0,
    });
    expectAllAccountedFor(result);
  });

  it.each([
    ["the same ID and another title", ["H-01", "Missing guard", "src/a.ts"], ["H-01", "Open redirect", "src/a.ts"]],
    ["the same ID and another file", ["H-01", "Missing guard", "src/a.ts"], ["H-01", "Missing guard", "src/b.ts"]],
    ["another ID with the same title and file", ["H-01", "Missing guard", "src/a.ts"], ["H-02", "Missing guard", "src/a.ts"]],
  ])("keeps both findings with %s", (_name, first, second) => {
    const [a, b] = [first, second].map(([ref, title, file]) => contractFinding(ref, title, file));
    const result = report(REPORT_HEAD, a, b);

    expect(result.findings.map((f) => [f.findingRef, f.title, f.filePath])).toEqual([first, second]);
    expect(result.diagnostic).toMatchObject({
      openers: 2,
      imported: 2,
      exactDuplicates: 0,
      legacyCollapsed: 0,
    });
    expectAllAccountedFor(result);
  });

  it("merges findings with no ID on title and file, and keeps the most severe one", () => {
    const result = report(
      ["## Grade: C", ""],
      legacyFinding("LOW", "Missing guard", "src/a.ts"),
      legacyFinding("INFO", "Open redirect", "src/a.ts"),
      legacyFinding("HIGH", "Missing guard", "src/a.ts"),
      legacyFinding("MEDIUM", "missing guard", "src/a.ts"),
      legacyFinding("LOW", "Missing guard", "src/b.ts")
    );

    expect(result.findings.map((f) => [f.severity, f.title, f.filePath, f.description])).toEqual([
      ["HIGH", "Missing guard", "src/a.ts", "HIGH text"],
      ["INFO", "Open redirect", "src/a.ts", "INFO text"],
      ["LOW", "Missing guard", "src/b.ts", "LOW text"],
    ]);
    expect(result.diagnostic).toMatchObject({
      openers: 5,
      imported: 3,
      exactDuplicates: 0,
      legacyCollapsed: 2,
    });
    expectAllAccountedFor(result);
  });

  it("builds the identity from the ID, the normalized title and the file", () => {
    const base = { findingRef: "H-01", title: "Missing guard", filePath: "src/a.ts" };

    expect(findingIdentity({ ...base, title: "  missing \t GUARD " })).toBe(findingIdentity(base));
    for (const other of [
      { ...base, findingRef: "H-02" },
      { ...base, findingRef: null },
      { ...base, title: "Open redirect" },
      { ...base, filePath: "src/b.ts" },
      { ...base, filePath: null },
    ]) {
      expect(findingIdentity(other)).not.toBe(findingIdentity(base));
    }
    // No separator inside a title can move a part of it into the file.
    expect(findingIdentity({ findingRef: null, title: "a|b", filePath: "c" })).not.toBe(
      findingIdentity({ findingRef: null, title: "a", filePath: "b|c" })
    );
  });
});

describe("parseAuditResult — import diagnostic", () => {
  const TABLE = (counts: Record<string, number>) => [
    "| Severity | Count |",
    "|----------|-------|",
    ...Object.entries(counts).map(([severity, count]) => `| ${severity} | ${count} |`),
    "",
  ];
  const ONE = contractFinding("H-01", "Problem A", "src/a.ts");

  it("describes a complete report", () => {
    const result = report(
      REPORT_HEAD,
      TABLE({ CRITICAL: 0, HIGH: 1, MEDIUM: 1 }),
      ONE,
      contractFinding("M-01", "Problem B", "src/b.ts"),
      COVERAGE_TAIL
    );

    expect(result.diagnostic).toEqual({
      openers: 2,
      imported: 2,
      exactDuplicates: 0,
      legacyCollapsed: 0,
      skippedPositive: 0,
      unimportedRefs: [],
      declaredTotal: 2,
      zeroDeclared: false,
      endsWithCoverage: true,
    });
  });

  it("reports a compact finding that reuses the ID of an imported one", () => {
    const result = report(REPORT_HEAD, TABLE({ HIGH: 2 }), ONE, ["**H-01:** Problem B in `src/b.ts`"]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ title: "Problem A", filePath: "src/a.ts" });
    expect(result.diagnostic).toMatchObject({ unimportedRefs: ["H-01"], declaredTotal: 2 });
    expectAllAccountedFor(result);
  });

  it("does not report a compact line that repeats an imported finding", () => {
    const result = report(REPORT_HEAD, ONE, ["## Priorities", "**H-01: Problem A**", "**File:** `src/a.ts`"]);

    expect(result.diagnostic).toMatchObject({ openers: 1, imported: 1, unimportedRefs: [] });
  });

  it.each([
    ["the same ID, title and file", ["### H-01: problem  a", "", "**File:** `src/a.ts:12`"], []],
    ["a compact copy", ["**H-01:** Problem A", "**File:** src/a.ts"], []],
    ["another title", ["### H-01: Problem B", "**File:** `src/a.ts`"], ["H-01"]],
    ["another file", ["### H-01: Problem A", "**File:** `src/b.ts`"], ["H-01"]],
    ["no file", ["### H-01: Problem A"], ["H-01"]],
    ["the file under another heading", ["### H-01: Problem A", "## Notes", "**File:** `src/a.ts`"], ["H-01"]],
    [
      "the file under the next title",
      ["### H-01: Problem A", "### H-02: Problem B", "**File:** `src/a.ts`"],
      ["H-01", "H-02"],
    ],
    ["an ID that is not in the report", ["### H-99: Sample", "**File:** `src/a.ts`"], ["H-99"]],
  ])("compares a finding inside a code block with the imported ones: %s", (_name, example, unimported) => {
    const result = report(
      REPORT_HEAD,
      ["### H-01: Problem A", "**File:** `src/a.ts`", "```md", ...example, "```"],
      // The end of the block ends the example too: this file is not its own.
      ["**File:** `src/a.ts`", ""],
      COVERAGE_TAIL
    );

    expect(titles(result)).toEqual([["H-01", "Problem A"]]);
    expect(result.diagnostic).toMatchObject({ openers: 1, imported: 1, unimportedRefs: unimported });
  });

  it("confirms a copy whose file stands below a code example with a title in it", () => {
    const result = report(
      REPORT_HEAD,
      ONE,
      ["**H-01:** Problem A", "```", "### H-77: Sample", "```", "- **File:** `src/a.ts`"]
    );

    expect(titles(result)).toEqual([["H-01", "Problem A"]]);
    expect(result.diagnostic.unimportedRefs).toEqual(["H-77"]);
  });

  it("reports a compact title above the first contract title of a report with no heading", () => {
    const result = report(["**M-01:** First issue in `src/z.ts`", ""], ONE);

    expect(titles(result)).toEqual([["H-01", "Problem A"]]);
    expect(result.diagnostic.unimportedRefs).toEqual(["M-01"]);
  });

  it("never confirms a finding with no file, even when the imported one has none", () => {
    const result = report(REPORT_HEAD, contractFinding("H-01", "Problem A", null), [
      "```md",
      "### H-01: Problem A",
      "```",
    ]);

    expect(result.findings[0].filePath).toBeNull();
    expect(result.diagnostic.unimportedRefs).toEqual(["H-01"]);
  });

  it("reports the compact lines inside a code block of a compact report", () => {
    const result = report([
      "# Audit",
      "",
      "**H-01:** Problem A in `src/a.ts`",
      "```",
      "**H-01:** Problem A in `src/a.ts`",
      "**H-02:** Problem B in `src/b.ts`",
      "### M-01: Problem C",
      "```",
      "**L-01:** Problem D",
    ]);

    expect(result.findings.map((f) => f.findingRef)).toEqual(["H-01", "L-01"]);
    expect(result.diagnostic).toMatchObject({ openers: 2, unimportedRefs: ["H-02", "M-01"] });
    expectAllAccountedFor(result);
  });

  it("counts the titles of a positive section, and never reports them as lost", () => {
    const result = report(
      REPORT_HEAD,
      ONE,
      ["## Strengths", "#### I-01: Naming is consistent", "**I-02 — Tests are fast:**", "Good."],
      ["**Related — I-03:** the build.", ""],
      COVERAGE_TAIL
    );

    expect(result.findings.map((f) => f.findingRef)).toEqual(["H-01"]);
    expect(result.diagnostic).toMatchObject({
      openers: 3,
      imported: 1,
      skippedPositive: 2,
      unimportedRefs: [],
    });
    expectAllAccountedFor(result);
  });

  it.each(["### I-01: Naming is consistent", "### [INFO] — Naming is consistent"])(
    "counts `%s` in a positive section as skipped, not as a finding",
    (title) => {
      const legacy = title.includes("[");
      const result = report(
        legacy ? ["# Audit", ""] : REPORT_HEAD,
        legacy ? legacyFinding("HIGH", "Problem A", "src/a.ts") : ONE,
        ["## Strengths", title, "**File:** `src/names.ts`", "**Description:** Good.", ""],
        COVERAGE_TAIL
      );

      expect(result.findings.map((f) => f.severity)).toEqual(["HIGH"]);
      expect(result.diagnostic).toMatchObject({ openers: 2, imported: 1, skippedPositive: 1, unimportedRefs: [] });
      expectAllAccountedFor(result);
    }
  );

  it("imports a finding with a real severity that stands right after a positive section", () => {
    const result = report(
      REPORT_HEAD,
      ["## Strengths", "### I-01: Naming is consistent", "Good.", ""],
      contractFinding("M-01", "Problem A", "src/a.ts"),
      contractFinding("I-02", "Problem B", "src/b.ts")
    );

    // M-01 ends the section, so I-02 is a finding too.
    expect(result.findings.map((f) => f.findingRef)).toEqual(["M-01", "I-02"]);
    expect(result.diagnostic).toMatchObject({ openers: 3, skippedPositive: 1 });
    expectAllAccountedFor(result);
  });

  it("reports the findings after a block that opens in a positive section and never closes", () => {
    const result = report(
      REPORT_HEAD,
      ONE,
      ["## Strengths", "Good naming.", "```ts", "const open = true;"],
      ["## Findings"],
      contractFinding("H-02", "Problem B", "src/b.ts")
    );

    expect(result.diagnostic).toMatchObject({
      openers: 1,
      skippedPositive: 0,
      unimportedRefs: ["H-02"],
    });
  });

  it("reports the findings after an unclosed block", () => {
    const result = report(
      REPORT_HEAD,
      contractFinding("H-01", "Problem A", "src/a.ts", "```ts", "const open = true;"),
      contractFinding("H-02", "Problem B", "src/b.ts", "```ts", "const inner = true;"),
      contractFinding("M-01", "Problem C", "src/c.ts"),
      COVERAGE_TAIL
    );

    expect(result.findings.map((f) => f.findingRef)).toEqual(["H-01"]);
    expect(result.diagnostic).toMatchObject({
      openers: 1,
      imported: 1,
      unimportedRefs: ["H-02", "M-01"],
      endsWithCoverage: false,
    });
    expectAllAccountedFor(result);
  });

  it("reports the findings that a wrapper with no closing line hides", () => {
    const result = report(
      ["```markdown"],
      REPORT_HEAD,
      contractFinding("H-01", "Problem A", "src/a.ts", "```ts", "a();", "```"),
      contractFinding("H-02", "Problem B", "src/b.ts"),
      COVERAGE_TAIL
    );

    expect(result.findings.map((f) => f.findingRef)).toEqual(["H-02"]);
    expect(result.diagnostic.unimportedRefs).toEqual(["H-01"]);
  });

  it.each([
    ["a table", TABLE({ CRITICAL: 1, HIGH: 2, INFO: 4 }), 7, false],
    ["no table", [], null, false],
    ["a table of zeros", TABLE({ CRITICAL: 0, HIGH: 0 }), 0, true],
    ["a second table of zeros", [...TABLE({ HIGH: 2 }), ...TABLE({ HIGH: 0 })], 2, false],
    ["a table inside a code block", ["```", ...TABLE({ HIGH: 0 }), "```"], null, false],
  ])("reads the declared total of a report with %s", (_name, table, declaredTotal, zeroDeclared) => {
    const result = report(REPORT_HEAD, table, COVERAGE_TAIL);

    expect(result.diagnostic).toMatchObject({ openers: 0, imported: 0, declaredTotal, zeroDeclared });
  });

  it.each([
    ["at the end", [...ONE, ...COVERAGE_TAIL], true],
    ["at the end, with a deeper heading below it", [...ONE, ...COVERAGE_TAIL, "### Notes"], true],
    ["in the middle", [...COVERAGE_TAIL, "", "## Findings", ...ONE], false],
    ["only inside a code block", [...ONE, "```", ...COVERAGE_TAIL, "```"], false],
    ["at the end, before a heading inside a code block", [...ONE, ...COVERAGE_TAIL, "```", "## Sample", "```"], true],
    ["under a heading that only starts with the word", [...ONE, "## Coverage gaps", "None."], false],
    ["nowhere", ONE, false],
  ])("tells if a report ends with Coverage: %s", (_name, body, endsWithCoverage) => {
    expect(report(REPORT_HEAD, body).diagnostic.endsWithCoverage).toBe(endsWithCoverage);
  });
});
