import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// A11y M-03: the loading skeleton has a name a screen reader can announce,
// and the pulse blocks are hidden from it.

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { ApiBudgetCard } from "@/components/projects/api-budget-card";

describe("ApiBudgetCard loading state", () => {
  it("announces the loading state and hides the skeleton blocks", () => {
    global.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch;

    render(<ApiBudgetCard projectId="p1" />);

    const status = screen.getByRole("status", { name: "Loading API budget" });
    const blocks = status.querySelectorAll(".animate-pulse");
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block).toHaveAttribute("aria-hidden", "true");
    }
  });
});
