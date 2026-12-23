import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import DashboardPage from "@/app/(dashboard)/dashboard/page";

afterEach(() => {
  vi.unstubAllGlobals();
});

// A11y M-03: a failed load was a plain paragraph, so it was never announced.
describe("DashboardPage, load failure", () => {
  it("announces the failure as an alert", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }));

    render(<DashboardPage />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Failed to load dashboard — please refresh.");
    // A11y M-02: the destructive token on its 10% tint is 4.16:1 in light mode.
    expect(alert).toHaveClass("text-red-700", "dark:text-destructive");
    expect(alert).not.toHaveClass("text-destructive");
  });
});
