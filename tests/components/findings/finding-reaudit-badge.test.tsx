import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FindingReauditBadge } from "@/components/findings/finding-reaudit-badge";

describe("FindingReauditBadge", () => {
  it("reuses the ✨ New badge for a finding the re-audit found first", () => {
    render(<FindingReauditBadge label={{ kind: "new" }} />);

    expect(screen.getByText("✨ New")).toBeInTheDocument();
  });

  it("dates a finding the earlier audits already had", () => {
    render(
      <FindingReauditBadge
        label={{ kind: "still-there", since: "24 Nov 2026", orEarlier: false }}
      />
    );

    expect(screen.getByText("Still there since 24 Nov 2026")).toBeInTheDocument();
  });

  it("says or earlier when the chain of matches stops at that date", () => {
    render(
      <FindingReauditBadge
        label={{ kind: "still-there", since: "29 Nov 2026", orEarlier: true }}
      />
    );

    expect(screen.getByText("Still there since 29 Nov 2026 or earlier")).toBeInTheDocument();
  });

  it("renders nothing without a label", () => {
    const { container } = render(<FindingReauditBadge label={null} />);

    expect(container).toBeEmptyDOMElement();
  });
});
