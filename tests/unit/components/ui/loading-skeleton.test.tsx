import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { LoadingSkeleton } from "@/components/ui/loading-skeleton";

// A11y M-03 (2026-11-28 audit): bare `animate-pulse` blocks tell a screen
// reader nothing. The skeleton is a status region with text.
describe("LoadingSkeleton", () => {
  it("is a status region that says what is loading", () => {
    render(<LoadingSkeleton label="Loading projects" className="h-32 animate-pulse" />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading projects");
  });

  it("keeps the label visually hidden and renders the blocks", () => {
    render(
      <LoadingSkeleton label="Loading prompts" className="space-y-4">
        <div data-testid="block" />
      </LoadingSkeleton>
    );

    expect(screen.getByText("Loading prompts")).toHaveClass("sr-only");
    expect(screen.getByTestId("block")).toBeInTheDocument();
  });
});
