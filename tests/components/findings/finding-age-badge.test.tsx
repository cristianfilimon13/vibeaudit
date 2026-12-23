import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FindingAgeBadge } from "@/components/findings/finding-age-badge";

describe("FindingAgeBadge", () => {
  it("renders 'since <date> · in N audits' when lineage data is present", () => {
    render(
      <FindingAgeBadge firstSeenAt="2026-05-22T00:00:00.000Z" occurrenceCount={5} />
    );
    expect(screen.getByText(/since/i)).toBeInTheDocument();
    expect(screen.getByText(/in 5 audits/)).toBeInTheDocument();
  });

  it("renders only the date when occurrenceCount is 1 (no '· in N audits')", () => {
    render(<FindingAgeBadge firstSeenAt="2026-05-22T00:00:00.000Z" occurrenceCount={1} />);
    expect(screen.getByText(/since/i)).toBeInTheDocument();
    expect(screen.queryByText(/in 1 audits/)).toBeNull();
  });

  it("renders nothing for a non-comparative finding (no lineage data)", () => {
    const { container } = render(<FindingAgeBadge />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when firstSeenAt is invalid and occurrenceCount is 1", () => {
    const { container } = render(
      <FindingAgeBadge firstSeenAt="not-a-date" occurrenceCount={1} />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
