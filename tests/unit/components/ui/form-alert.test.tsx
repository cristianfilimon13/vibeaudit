import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FormAlert } from "@/components/ui/form-alert";

// A11y H-02 (2026-11-28 audit): form errors must stay on screen and be
// announced, not live only in a toast.
describe("FormAlert", () => {
  it("renders a persistent alert with the id the field links to", () => {
    render(<FormAlert id="wizard-error">Could not create project</FormAlert>);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Could not create project");
    expect(alert).toHaveAttribute("id", "wizard-error");
  });

  it("keeps 4.5:1 text in the light theme (red-700) and the token in dark", () => {
    render(<FormAlert id="e">Error</FormAlert>);

    expect(screen.getByRole("alert")).toHaveClass("text-red-700", "dark:text-destructive");
  });

  it("renders nothing when there is no message", () => {
    const { container } = render(<FormAlert id="e">{null}</FormAlert>);

    expect(container).toBeEmptyDOMElement();
  });
});
