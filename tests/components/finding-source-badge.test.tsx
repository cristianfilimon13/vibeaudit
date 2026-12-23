import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FindingSourceBadge } from "@/components/findings/finding-source-badge";

describe("FindingSourceBadge", () => {
  it("labels static analyzer findings", () => {
    render(<FindingSourceBadge source="STATIC_ANALYZER" />);

    expect(screen.getByText("Static")).toBeInTheDocument();
    expect(screen.getByTitle(/Static analyzer evidence/)).toBeInTheDocument();
  });

  it("labels checklist findings as deterministic checks", () => {
    render(<FindingSourceBadge source="CHECKLIST" />);

    expect(screen.getByText("Check")).toBeInTheDocument();
    expect(
      screen.getByTitle("Deterministic check from the project checklist"),
    ).toBeInTheDocument();
  });

  it("labels LLM findings", () => {
    render(<FindingSourceBadge source="LLM" />);

    expect(screen.getByText("LLM")).toBeInTheDocument();
    expect(screen.getByTitle(/language model audit/)).toBeInTheDocument();
  });

  // The explanations must not live in `title` only.
  it.each([
    ["CHECKLIST", "Check", "Deterministic check from the project checklist"],
    ["STATIC_ANALYZER", "Static", "Static analyzer evidence from repo files or existing artifacts"],
    ["LLM", "LLM", "Finding reported by the language model audit"],
  ] as const)("reads the %s explanation to a screen reader", (source, label, explanation) => {
    render(<FindingSourceBadge source={source} />);

    const note = screen.getByText(`. ${explanation}`);
    expect(note).toHaveClass("sr-only");
    expect(note.parentElement).toHaveTextContent(`${label}. ${explanation}`);
  });
});
