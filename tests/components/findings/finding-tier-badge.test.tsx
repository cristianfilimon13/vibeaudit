import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { EmptyActiveNotice } from "@/components/findings/empty-active-notice";
import { FindingTierBadge } from "@/components/findings/finding-tier-badge";

describe("FindingTierBadge", () => {
  it("renders New only for new lineage findings", () => {
    render(<FindingTierBadge status="OPEN" lineageStatus="NEW" />);

    expect(screen.getByText("✨ New")).toBeInTheDocument();
  });

  it("renders Resolved for lineage-resolved findings", () => {
    render(<FindingTierBadge status="OPEN" lineageStatus="RESOLVED" />);

    expect(screen.getByText("Resolved")).toBeInTheDocument();
  });

  it("renders Fixed for fixed findings without resolved lineage", () => {
    render(<FindingTierBadge status="FIXED" lineageStatus="CARRIED_OVER" />);

    expect(screen.getByText("Fixed")).toBeInTheDocument();
  });

  it("renders Fixed instead of New for fixed findings introduced in the current run", () => {
    render(<FindingTierBadge status="FIXED" lineageStatus="NEW" />);

    expect(screen.getByText("Fixed")).toBeInTheDocument();
    expect(screen.queryByText("✨ New")).not.toBeInTheDocument();
  });

  it("renders nothing for ordinary active findings", () => {
    const { container } = render(
      <FindingTierBadge status="OPEN" lineageStatus="CARRIED_OVER" />
    );

    expect(container).toBeEmptyDOMElement();
  });
});

describe("EmptyActiveNotice", () => {
  it("renders the empty active message", () => {
    render(<EmptyActiveNotice />);

    expect(screen.getByText("Nothing to fix here")).toBeInTheDocument();
  });
});
