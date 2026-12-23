import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { TEXT_FIELD_MAX_CHARS, capText } from "@/lib/audit/text-limits";
import { parseAuditResult } from "@/lib/audit/parser";

describe("capText", () => {
  it("passes through values within the limit unchanged", () => {
    expect(capText("hello")).toBe("hello");
    expect(capText("x".repeat(TEXT_FIELD_MAX_CHARS))).toHaveLength(
      TEXT_FIELD_MAX_CHARS
    );
  });

  it("truncates and appends a visible marker, never exceeding the cap", () => {
    const result = capText("x".repeat(TEXT_FIELD_MAX_CHARS + 1000));
    expect(result).not.toBeNull();
    expect(result!.length).toBeLessThanOrEqual(TEXT_FIELD_MAX_CHARS);
    expect(result!.endsWith("[truncated]")).toBe(true);
  });

  it("respects a custom max", () => {
    const result = capText("a".repeat(50), 20);
    expect(result!.length).toBeLessThanOrEqual(20);
    expect(result!.endsWith("[truncated]")).toBe(true);
  });

  it("passes null/undefined through as null", () => {
    expect(capText(null)).toBeNull();
    expect(capText(undefined)).toBeNull();
  });
});

describe("completeFinding caps via parseAuditResult", () => {
  it("caps description, codeSnippet and suggestion at the parse boundary", () => {
    const huge = "A".repeat(TEXT_FIELD_MAX_CHARS + 5000);
    const markdown = [
      "## Findings",
      "",
      "### [HIGH] — Oversized finding",
      "",
      `**Description:** ${huge}`,
      "",
      "**Remediation:**",
      huge,
      "",
      "```js",
      huge,
      "```",
      "",
    ].join("\n");

    const result = parseAuditResult(markdown);
    expect(result.findings.length).toBeGreaterThan(0);

    for (const finding of result.findings) {
      expect(finding.description.length).toBeLessThanOrEqual(TEXT_FIELD_MAX_CHARS);
      if (finding.codeSnippet) {
        expect(finding.codeSnippet.length).toBeLessThanOrEqual(
          TEXT_FIELD_MAX_CHARS
        );
      }
      if (finding.suggestion) {
        expect(finding.suggestion.length).toBeLessThanOrEqual(
          TEXT_FIELD_MAX_CHARS
        );
      }
    }
  });
});
