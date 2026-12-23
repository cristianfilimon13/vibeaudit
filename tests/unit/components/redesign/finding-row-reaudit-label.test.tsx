import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FindingRow, type FindingRowData } from "@/components/redesign/primitives/finding-row";

const finding: FindingRowData = {
  id: "f1",
  severity: "MEDIUM",
  status: "OPEN",
  title: "Missing label",
  description: "The input has no label.",
  filePath: "src/app/form.tsx",
  reauditLabel: { kind: "still-there", since: "24 Nov 2026", orEarlier: true },
};

function renderRow(data: FindingRowData) {
  return render(<FindingRow finding={data} expanded={false} onToggle={() => {}} />);
}

describe("FindingRow re-audit label", () => {
  it("puts the label under the title, so it never takes the title's width", () => {
    renderRow(finding);

    const titleColumn = screen.getByText("Missing label").parentElement;
    expect(titleColumn).toContainElement(
      screen.getByText("Still there since 24 Nov 2026 or earlier")
    );
  });

  it("cuts a long label to the title column's width", () => {
    renderRow(finding);

    const text = screen.getByText("Still there since 24 Nov 2026 or earlier");
    expect(text).toHaveClass("truncate");
    expect(text.closest("[data-slot=badge]")).toHaveClass("max-w-full");
  });

  it("hides Still there on a fixed finding: the fix is newer than the re-audit", () => {
    renderRow({ ...finding, status: "FIXED" });

    expect(screen.getByText("Fixed")).toBeInTheDocument();
    expect(screen.queryByText(/Still there/)).not.toBeInTheDocument();
  });

  it("keeps Still there on a finding marked resolved and not yet re-checked", () => {
    renderRow({ ...finding, status: "RESOLVED" });

    expect(screen.getByText("Still there since 24 Nov 2026 or earlier")).toBeInTheDocument();
  });

  it("keeps New on a fixed finding", () => {
    renderRow({ ...finding, status: "FIXED", reauditLabel: { kind: "new" } });

    expect(screen.getByText("✨ New")).toBeInTheDocument();
  });
});
