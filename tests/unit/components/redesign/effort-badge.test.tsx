import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { EFFORT_HELP_TEXT, EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { gradePillRadius, gradePillSizes } from "@/components/redesign/primitives/grade-pill";

describe("EffortBadge", () => {
  it("renders each cleanup effort label", () => {
    for (const effort of ["XS", "S", "M", "L", "XL"] as const) {
      const { unmount } = render(<EffortBadge effort={effort} />);
      expect(screen.getByText(effort)).toHaveAttribute("data-effort", effort);
      unmount();
    }
  });

  it("renders a placeholder for null effort", () => {
    render(<EffortBadge effort={null} />);
    expect(screen.getByText("—")).toHaveAttribute("data-effort", "unknown");
  });

  it("takes the GradePill box and radius at every size", () => {
    for (const size of Object.keys(gradePillSizes) as Array<keyof typeof gradePillSizes>) {
      const { container, unmount } = render(<EffortBadge effort="XL" size={size} />);
      const badge = container.firstChild as HTMLElement;
      const [height, width] = gradePillSizes[size].split(" ");
      expect(badge).toHaveClass(height, width, gradePillRadius[size]);
      unmount();
    }
  });

  it("names the effort for assistive tech", () => {
    const { rerender } = render(<EffortBadge effort="M" />);
    expect(screen.getByLabelText("Cleanup effort M")).toBeInTheDocument();

    rerender(<EffortBadge effort={null} />);
    expect(screen.getByLabelText("Cleanup effort unknown")).toBeInTheDocument();
  });

  // A11y L-01: a plain span does not reliably take an author-supplied name.
  it("exposes the effort as a named image", () => {
    const { rerender } = render(<EffortBadge effort="M" />);
    expect(screen.getByRole("img", { name: "Cleanup effort M" })).toBeInTheDocument();

    rerender(<EffortBadge effort={null} />);
    expect(screen.getByRole("img", { name: "Cleanup effort unknown" })).toBeInTheDocument();
  });

  it("exports one help text for every surface", () => {
    expect(EFFORT_HELP_TEXT).toBe(
      "Cleanup effort, from XS to XL: how much work the graded findings need. Critical and high findings weigh the most."
    );
  });
});
