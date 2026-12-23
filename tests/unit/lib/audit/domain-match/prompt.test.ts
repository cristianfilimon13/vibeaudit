import { describe, expect, it } from "vitest";
import { buildDomainMatchPrompt, DOMAIN_MATCH_PROMPT_VERSION } from "@/lib/audit/domain-match/prompt";
import type { DomainMatchInputFinding } from "@/lib/audit/domain-match/types";

const finding: DomainMatchInputFinding = {
  id: "real-database-id",
  title: "Missing label",
  severity: "HIGH",
  category: "Accessibility",
  location: "src/input.tsx:12",
  description: "A form control has no accessible label.",
};

describe("buildDomainMatchPrompt", () => {
  it("uses ordered aliases and sends only the matching fields", () => {
    const older = { ...finding, codeSnippet: "snippet-to-exclude" };
    const { system, user, aliases } = buildDomainMatchPrompt(
      [{ ...older, id: "db-older-first" }, { ...older, id: "db-older-second" }],
      [finding],
    );
    expect(DOMAIN_MATCH_PROMPT_VERSION).toBe("v1");
    expect(aliases).toEqual({
      older: { O1: "db-older-first", O2: "db-older-second" },
      newer: { N1: "real-database-id" },
    });
    const prompt = system + user;
    for (const excluded of ["db-older-first", "db-older-second", finding.id, "codeSnippet", "snippet-to-exclude"]) {
      expect(prompt).not.toContain(excluded);
    }
    for (const included of ["O1", "O2", "N1", finding.title, finding.category, finding.location, finding.description]) {
      expect(user).toContain(included);
    }
  });
});
