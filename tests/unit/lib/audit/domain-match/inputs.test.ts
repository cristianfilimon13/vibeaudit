import { describe, expect, it } from "vitest";
import { computeDomainMatchInputsHash, toDomainMatchInput } from "@/lib/audit/domain-match/inputs";

const finding = {
  id: "finding-a",
  title: "Unlabeled input",
  severity: "MEDIUM",
  reviewedSeverity: "HIGH",
  category: "Accessibility",
  filePath: "src/input.tsx",
  lineNumber: 12,
  description: "A form control has no accessible label.",
  status: "OPEN",
  acceptedRiskId: null,
} as const;

describe("domain match inputs", () => {
  it("selects effective severity and location and limits descriptions to 500 characters", () => {
    const description = "a".repeat(501);
    expect(toDomainMatchInput({ ...finding, description })).toEqual({
      id: finding.id,
      title: finding.title,
      severity: "HIGH",
      category: "Accessibility",
      location: "src/input.tsx:12",
      description: description.slice(0, 500),
    });
    expect(toDomainMatchInput({ ...finding, lineNumber: null }).location).toBe("src/input.tsx");
    expect(toDomainMatchInput({ ...finding, filePath: null }).location).toBeNull();
  });

  it("hashes each side independently of finding order and triage", () => {
    const first = toDomainMatchInput(finding);
    const second = toDomainMatchInput({ ...finding, id: "finding-b" });
    const changedTriage = { ...finding, status: "ACCEPTED_RISK", acceptedRiskId: "risk-a" };
    const hash = computeDomainMatchInputsHash([first, second], [first]);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(computeDomainMatchInputsHash([second, toDomainMatchInput(changedTriage)], [first])).toBe(hash);
    expect(computeDomainMatchInputsHash([first], [first, second])).not.toBe(hash);
  });

  it.each([
    { title: "Changed title" },
    { description: "Changed description" },
  ])("changes the hash when input text changes (%j)", (update) => {
    const original = toDomainMatchInput(finding);
    const changed = toDomainMatchInput({ ...finding, ...update });
    expect(computeDomainMatchInputsHash([original], [changed]))
      .not.toBe(computeDomainMatchInputsHash([original], [original]));
  });
});
