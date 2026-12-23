import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { GradePill, gradePillSizes } from "@/components/redesign/primitives/grade-pill";

describe("GradePill", () => {
  it("renders each grade letter with matching data-grade attribute", () => {
    for (const grade of ["A", "B", "C", "D", "E", "F"] as const) {
      const { unmount } = render(<GradePill grade={grade} />);
      const pill = screen.getByText(grade);
      expect(pill).toHaveAttribute("data-grade", grade);
      unmount();
    }
  });

  it("renders the canonical lowest grade E (not as unknown)", () => {
    render(<GradePill grade="E" />);
    const pill = screen.getByText("E");
    expect(pill).toHaveAttribute("data-grade", "E");
  });

  it("normalizes multi-character grades to first letter", () => {
    render(<GradePill grade="B+" />);
    expect(screen.getByText("B")).toHaveAttribute("data-grade", "B");
  });

  it("renders unknown variant for null/undefined/empty grade", () => {
    const { rerender } = render(<GradePill grade={null} />);
    expect(screen.getByText("—")).toHaveAttribute("data-grade", "unknown");

    rerender(<GradePill grade={undefined} />);
    expect(screen.getByText("—")).toHaveAttribute("data-grade", "unknown");

    rerender(<GradePill grade="" />);
    expect(screen.getByText("—")).toHaveAttribute("data-grade", "unknown");
  });

  it("renders unknown variant for unrecognized letters", () => {
    render(<GradePill grade="Z" />);
    expect(screen.getByText("—")).toHaveAttribute("data-grade", "unknown");
  });

  it("applies size class for each size variant", () => {
    for (const size of Object.keys(gradePillSizes) as Array<keyof typeof gradePillSizes>) {
      const { container, unmount } = render(<GradePill grade="A" size={size} />);
      const pill = container.firstChild as HTMLElement;
      expect(pill.className).toContain(gradePillSizes[size].split(" ")[0]);
      unmount();
    }
  });

  // A11y L-01: a plain span does not reliably take an author-supplied name.
  it("exposes the grade as a named image", () => {
    const { rerender } = render(<GradePill grade="B" />);
    expect(screen.getByRole("img", { name: "Grade B" })).toBeInTheDocument();

    rerender(<GradePill grade={null} />);
    expect(screen.getByRole("img", { name: "Grade unknown" })).toBeInTheDocument();
  });

  it("merges custom className", () => {
    render(<GradePill grade="A" className="my-extra" />);
    const pill = screen.getByText("A");
    expect(pill.className).toContain("my-extra");
  });
});
