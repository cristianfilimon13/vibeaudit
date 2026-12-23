import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SortHeader } from "@/components/redesign/projects/sort-header";

// A11y M-02: the arrow glyph was read aloud and the sort order was not exposed.
describe("SortHeader", () => {
  it.each([
    ["asc", "▲", "sorted ascending"],
    ["desc", "▼", "sorted descending"],
  ] as const)("hides the %s glyph and says the order in words", (dir, glyph, words) => {
    render(<SortHeader label="Grade" dir={dir} onToggle={() => {}} />);

    expect(screen.getByText(glyph)).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText(`, ${words}`)).toHaveClass("sr-only");
    expect(screen.getByRole("button", { name: `Grade, ${words}` })).toBeInTheDocument();
  });

  it("adds nothing when the column is not the active sort", () => {
    render(<SortHeader label="Grade" dir={null} onToggle={() => {}} />);

    expect(screen.queryByText(/sorted/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Grade" })).toBeInTheDocument();
  });
});
