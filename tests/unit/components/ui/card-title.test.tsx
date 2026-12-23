import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CardTitle } from "@/components/ui/card";

// A11y H-06 (2026-12-01 audit): card titles were plain divs, so a screen
// reader could not jump between sections by heading.
describe("CardTitle", () => {
  it("is a level 2 heading by default", () => {
    render(<CardTitle className="text-base">Source</CardTitle>);

    const heading = screen.getByRole("heading", { level: 2, name: "Source" });
    expect(heading).toHaveAttribute("data-slot", "card-title");
    expect(heading).toHaveClass("font-semibold", "text-base");
  });

  it("renders its child as the title with asChild", () => {
    render(
      <CardTitle asChild className="text-2xl">
        <h1>Sign in</h1>
      </CardTitle>
    );

    const heading = screen.getByRole("heading", { level: 1, name: "Sign in" });
    expect(heading).toHaveAttribute("data-slot", "card-title");
    expect(heading).toHaveClass("font-semibold", "text-2xl");
    expect(screen.getAllByRole("heading")).toHaveLength(1);
  });
});
