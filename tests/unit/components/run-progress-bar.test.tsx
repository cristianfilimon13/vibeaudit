import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RunProgressBar } from "@/components/audit/run-progress-bar";

// A11y L-04: the progress bar had no accessible name.
describe("RunProgressBar", () => {
  it("names the progress bar and reports its rounded value", () => {
    render(<RunProgressBar percent={42.6} label="Overall audit progress" />);

    const bar = screen.getByRole("progressbar", { name: "Overall audit progress" });
    expect(bar).toHaveAttribute("aria-valuenow", "43");
  });
});
