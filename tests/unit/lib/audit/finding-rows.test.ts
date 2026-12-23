import { describe, expect, it } from "vitest";

import { prepareLlmFindingRow } from "@/lib/audit/finding-rows";
import type { ParsedFinding } from "@/lib/audit/parser";

// Fake, and joined here so that no scanner reads it as a key.
const SECRET = ["sk", "synthetic", "not", "a", "real", "key"].join("-");

const finding: ParsedFinding = {
  severity: "HIGH",
  category: "SECURITY",
  title: "Missing owner check",
  description: "The read path has no owner check.",
  filePath: "src/api/orders.ts",
  lineNumber: 12,
  codeSnippet: null,
  suggestion: "Add the check.",
  findingRef: "H-01",
};

describe("prepareLlmFindingRow", () => {
  it("keeps a finding with no secret as it is", () => {
    expect(prepareLlmFindingRow(finding)).toEqual({ ...finding, redactionApplied: false });
  });

  it.each(["category", "title", "description", "suggestion", "codeSnippet"] as const)(
    "masks a secret in the %s",
    (field) => {
      const row = prepareLlmFindingRow({ ...finding, [field]: `Key ${SECRET}` });

      expect(row).toMatchObject({ [field]: "Key sk-***REDACTED***", redactionApplied: true });
    },
  );

  it("leaves out a path with a secret and keeps its digest", () => {
    const row = prepareLlmFindingRow({ ...finding, filePath: `config/${SECRET}.json` });

    expect(row).toMatchObject({
      filePath: null,
      sourceMetadata: { pathRedacted: true, pathDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      redactionApplied: true,
    });
  });

  it("leaves out a path that is already masked, with no digest of the lost path", () => {
    const row = prepareLlmFindingRow({ ...finding, filePath: "config/sk-***REDACTED***.json" });

    expect(row).toMatchObject({ filePath: null, redactionApplied: true });
    expect(row.sourceMetadata).toEqual({ pathRedacted: true });
  });
});
