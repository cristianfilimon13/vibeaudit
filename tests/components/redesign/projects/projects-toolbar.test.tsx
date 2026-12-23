import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ProjectsToolbar } from "@/components/redesign/projects/projects-toolbar";

function renderToolbar(view: "cards" | "table", onView = vi.fn()) {
  render(
    <ProjectsToolbar
      search=""
      onSearch={vi.fn()}
      view={view}
      onView={onView}
      visible={3}
      total={3}
    />
  );
  return onView;
}

// A11y M-02: the Cards / Table buttons changed only their variant.
describe("ProjectsToolbar, view switch", () => {
  it.each([
    ["cards", "true", "false"],
    ["table", "false", "true"],
  ] as const)("with view=%s exposes Cards=%s and Table=%s as aria-pressed", (view, cards, table) => {
    renderToolbar(view);

    expect(screen.getByRole("button", { name: "Cards" })).toHaveAttribute("aria-pressed", cards);
    expect(screen.getByRole("button", { name: "Table" })).toHaveAttribute("aria-pressed", table);
  });

  it("still switches the view on click", () => {
    const onView = renderToolbar("cards");

    fireEvent.click(screen.getByRole("button", { name: "Table" }));

    expect(onView).toHaveBeenCalledWith("table");
  });
});
