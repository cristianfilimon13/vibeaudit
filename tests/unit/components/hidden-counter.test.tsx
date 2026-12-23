import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { HiddenCounter } from "@/components/redesign/primitives/hidden-counter";

describe("HiddenCounter", () => {
  it("renders nothing when count is zero", () => {
    const { container } = render(<HiddenCounter count={0} level="run" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders the hidden findings label and in-app link", () => {
    render(<HiddenCounter count={3} level="run" variant="in-app" />);
    expect(screen.getByText("3 findings hidden by quality review")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Learn more" })).toHaveAttribute(
      "href",
      "/help/quality-review"
    );
  });

  it("uses an external link variant when requested", () => {
    render(<HiddenCounter count={2} level="domain" variant="external" />);
    const link = screen.getByRole("link", { name: "Learn more" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener");
  });

  // amber-200 / amber-300 text is unreadable on the light card. Light mode
  // reads amber-700; the dark theme keeps the light ambers.
  it.each(["in-app", "external"] as const)(
    "uses a readable amber on both themes (%s)",
    (variant) => {
      render(<HiddenCounter count={3} level="run" variant={variant} />);
      for (const element of [
        screen.getByText("3 findings hidden by quality review"),
        screen.getByRole("link", { name: "Learn more" }),
      ]) {
        const classes = element.className.split(/\s+/);
        expect(classes).toContain("text-amber-700");
        expect(classes.some((c) => /^text-amber-[23]00$/.test(c))).toBe(false);
        expect(classes.some((c) => /^dark:text-amber-[23]00$/.test(c))).toBe(true);
      }
    }
  );

  // A11y L-02: the explanation lived only in a `title` on a span that takes no
  // focus. A screen reader reads it after the badge, and the "Learn more" link
  // carries it as its description.
  it.each(["in-app", "external"] as const)(
    "exposes the explanation to assistive technology (%s)",
    (variant) => {
      render(<HiddenCounter count={3} level="run" variant={variant} />);
      const explanation = /weak or contradicted evidence were filtered/i;
      expect(screen.getByText(explanation)).toHaveClass("sr-only");
      expect(screen.getByRole("link", { name: "Learn more" })).toHaveAccessibleDescription(
        explanation
      );
    }
  );
});

