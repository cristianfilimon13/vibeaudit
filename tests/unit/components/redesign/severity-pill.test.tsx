import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SeverityPill } from "@/components/redesign/primitives/severity-pill";

describe("SeverityPill", () => {
  it("renders normalized lowercase severity label", () => {
    render(<SeverityPill severity="HIGH" />);
    expect(screen.getByText("high")).toBeInTheDocument();
  });

  it("falls back to info for unknown severity", () => {
    render(<SeverityPill severity="dangerous" />);
    expect(screen.getByText("info")).toBeInTheDocument();
  });

  it("renders count when provided", () => {
    render(<SeverityPill severity="critical" count={7} />);
    expect(screen.getByText("critical")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
  });

  it("omits count when undefined", () => {
    const { container } = render(<SeverityPill severity="medium" />);
    // Only the label span is rendered (no count span).
    expect(container.querySelectorAll("span > span")).toHaveLength(0);
  });

  it("renders 0 count explicitly when passed", () => {
    render(<SeverityPill severity="low" count={0} />);
    expect(screen.getByText("0")).toBeInTheDocument();
  });
});
