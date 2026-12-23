import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  SeverityMixBar,
  SeverityMixCount,
  SeverityMixFooter,
} from "@/components/redesign/primitives/severity-mix";

describe("SeverityMixBar", () => {
  it("sets the bar width to graded / max and puts the total after it", () => {
    render(<SeverityMixBar counts={{ high: 2, medium: 4, low: 3, info: 7 }} max={18} />);

    const fill = screen.getByTestId("severity-mix-fill");
    expect(fill.style.width).toBe("50%");
    const total = screen.getByTestId("severity-mix-total");
    expect(total).toHaveTextContent("9");
    // In flow, 8px after the painted bar.
    expect(total.previousElementSibling).toBe(fill);
    expect(total).toHaveClass("ml-2");
  });

  it("keeps the total clear of a bar its segment minimums widen", () => {
    render(<SeverityMixBar counts={{ critical: 1, high: 1, medium: 1, low: 1 }} max={100} />);

    const fill = screen.getByTestId("severity-mix-fill");
    expect(fill.style.width).toBe("4%");
    // 4 segments × 3px + 3 gaps × 2px: the bar never paints narrower.
    expect(fill.style.minWidth).toBe("18px");
    expect(fill).toHaveClass("shrink-0");
    const total = screen.getByTestId("severity-mix-total");
    expect(total.previousElementSibling).toBe(fill);
    expect(total).not.toHaveClass("absolute");
  });

  it("sizes each segment by its count and skips zero severities", () => {
    const { container } = render(
      <SeverityMixBar counts={{ critical: 0, high: 2, medium: 4, low: 3 }} max={9} />
    );

    expect(container.querySelector('[data-severity="critical"]')).toBeNull();
    expect(container.querySelector<HTMLElement>('[data-severity="medium"]')?.style.flexGrow).toBe("4");
    expect(screen.getByTestId("severity-mix-fill").style.width).toBe("100%");
  });

  // A11y H-04: the segments carried the breakdown in `title` only, and a
  // narrow table hides the count columns.
  it("summarizes every severity in words for screen readers", () => {
    render(<SeverityMixBar counts={{ critical: 2, high: 1, low: 3, info: 4 }} max={10} />);

    expect(
      screen.getByText("2 critical findings, 1 high finding, 3 low findings, 4 info findings")
    ).toHaveClass("sr-only");
  });

  it("hides the coloured segments from assistive technology", () => {
    const { container } = render(<SeverityMixBar counts={{ high: 2, medium: 4 }} max={9} />);

    const segments = container.querySelectorAll("[data-severity]");
    expect(segments).toHaveLength(2);
    for (const segment of Array.from(segments)) {
      expect(segment).toHaveAttribute("aria-hidden", "true");
    }
  });

  it("says info only when a row has info findings and no graded ones", () => {
    render(<SeverityMixBar counts={{ info: 3 }} max={18} />);

    expect(screen.getByText("3 info only")).toBeInTheDocument();
    expect(screen.queryByTestId("severity-mix-fill")).not.toBeInTheDocument();
  });

  it("says no findings when a row has none", () => {
    render(<SeverityMixBar counts={{}} max={18} />);

    expect(screen.getByText("No findings")).toBeInTheDocument();
  });
});

describe("SeverityMixCount", () => {
  it("shows a muted dot for 0 and keeps the 0 for screen readers", () => {
    const { container } = render(<SeverityMixCount count={0} />);

    expect(screen.getByText("·")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("0")).toHaveClass("sr-only");
    expect(container).toHaveTextContent("·0");
  });

  it("shows the count, semibold when strong", () => {
    render(<SeverityMixCount count={12} strong />);

    expect(screen.getByText("12")).toHaveClass("font-semibold");
  });
});

describe("SeverityMixFooter", () => {
  it("names the shared scale and the info rule", () => {
    render(<SeverityMixFooter max={18} />);

    expect(
      screen.getByText("Bars share one scale: the longest is 18 graded findings.")
    ).toBeInTheDocument();
    expect(screen.getByText("Info findings don't count toward the grade.")).toBeInTheDocument();
  });

  it("drops the scale sentence when no row has graded findings", () => {
    render(<SeverityMixFooter max={0} />);

    expect(screen.queryByText(/Bars share one scale/)).not.toBeInTheDocument();
    expect(screen.getByText("Info findings don't count toward the grade.")).toBeInTheDocument();
  });
});
