import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RefinementBadge } from "@/components/redesign/primitives/refinement-badge";

describe("RefinementBadge", () => {
  it("renders a partial badge", () => {
    render(<RefinementBadge status="PARTIAL_FAILED" />);
    expect(screen.getByTestId("refinement-badge-partial")).toBeInTheDocument();
  });

  it("renders a failed badge", () => {
    render(<RefinementBadge status="FAILED" />);
    expect(screen.getByTestId("refinement-badge-failed")).toBeInTheDocument();
  });

  it("renders a distinct badge for missing status", () => {
    render(<RefinementBadge status={null} />);
    expect(screen.getByTestId("refinement-badge-missing")).toBeInTheDocument();
  });
});

// A11y M-04, L-02: the badge text reads on the light theme too, and its
// explanation reaches a screen reader (an aria-label on a span replaced the
// visible text and dropped the explanation).
describe("RefinementBadge accessibility", () => {
  const cases = [
    { status: "PARTIAL_FAILED" as const, testId: "refinement-badge-partial", label: "Partial review" },
    { status: "FAILED" as const, testId: "refinement-badge-failed", label: "Review failed" },
    { status: null, testId: "refinement-badge-missing", label: "Review unavailable" },
  ];

  it.each(cases)("$label: no aria-label, the explanation is in the text", ({ status, testId, label }) => {
    render(<RefinementBadge status={status} />);
    const badge = screen.getByTestId(testId);
    expect(badge).not.toHaveAttribute("aria-label");
    expect(badge).toHaveTextContent(label);
    expect(badge).toHaveTextContent(/score comparison may be less precise/i);
  });

  it.each(cases)("$label: no pale text colour without a dark-theme prefix", ({ status, testId }) => {
    render(<RefinementBadge status={status} />);
    const classes = screen.getByTestId(testId).className.split(/\s+/);
    expect(classes.filter((c) => /^text-[a-z]+-(50|100|200|300|400)$/.test(c))).toEqual([]);
  });
});

