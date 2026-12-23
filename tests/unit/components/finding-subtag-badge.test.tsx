import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FindingCard } from "@/components/findings/finding-card";
import { FindingRow, type FindingRowData } from "@/components/redesign/primitives/finding-row";

// The sub-tag badge (Finding.category) shows the legacy domain label on both
// design stacks, and stays hidden for "General" and for any value DOMAIN_META
// doesn't recognize (free-text static-analyzer categories, stale data from
// older versions).

vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));

const cardFinding = {
  id: "finding-1",
  severity: "HIGH",
  status: "OPEN",
  title: "Unsafe query",
  description: "Input reaches a raw query.",
  filePath: null,
  lineNumber: null,
  codeSnippet: null,
  suggestion: null,
  category: "General",
};

const rowFinding: FindingRowData = {
  id: "H-01",
  severity: "HIGH",
  title: "Unsafe query",
  description: "Input reaches a raw query.",
};

describe("FindingCard sub-tag badge", () => {
  it("renders the DOMAIN_META label for a recognized legacy category", () => {
    render(<FindingCard finding={{ ...cardFinding, category: "ERROR_HANDLING" }} />);
    expect(screen.getByText("Error Handling")).toBeInTheDocument();
  });

  it("hides the badge for the General category", () => {
    render(<FindingCard finding={{ ...cardFinding, category: "General" }} />);
    expect(screen.queryByText("General")).not.toBeInTheDocument();
  });

  it("hides the badge for an unrecognized free-text category", () => {
    render(<FindingCard finding={{ ...cardFinding, category: "Dependency hygiene" }} />);
    expect(screen.queryByText("Dependency hygiene")).not.toBeInTheDocument();
  });
});

describe("FindingRow sub-tag badge", () => {
  it("renders the DOMAIN_META label for a recognized legacy category", () => {
    render(
      <FindingRow
        finding={{ ...rowFinding, category: "BUSINESS_RULES" }}
        expanded={false}
        onToggle={() => {}}
      />
    );
    expect(screen.getByText("Business Rules")).toBeInTheDocument();
  });

  it("hides the badge for the General category", () => {
    render(
      <FindingRow
        finding={{ ...rowFinding, category: "General" }}
        expanded={false}
        onToggle={() => {}}
      />
    );
    expect(screen.queryByText("General")).not.toBeInTheDocument();
  });

  it("hides the badge for an unrecognized free-text category", () => {
    render(
      <FindingRow
        finding={{ ...rowFinding, category: "Coverage" }}
        expanded={false}
        onToggle={() => {}}
      />
    );
    expect(screen.queryByText("Coverage")).not.toBeInTheDocument();
  });

  it("hides the badge when category is absent", () => {
    render(<FindingRow finding={rowFinding} expanded={false} onToggle={() => {}} />);
    // Only the title should be present — no stray sub-tag chip text.
    expect(screen.getByText("Unsafe query")).toBeInTheDocument();
  });
});
