import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// A11y L-03 (2026-12-01 audit): the fallback pages had no main landmark, and
// the global error page, which replaces the root layout, had no title.

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import GlobalError from "@/app/global-error";
import NotFound from "@/app/not-found";

afterEach(() => cleanup());

describe("fallback page structure", () => {
  it("puts the not-found page in a main landmark", () => {
    render(<NotFound />);

    expect(
      within(screen.getByRole("main")).getByRole("heading", { level: 1, name: "Page not found" })
    ).toBeInTheDocument();
  });

  it("gives the global error page a main landmark and a title", () => {
    // It renders its own <html>, so it mounts on the document.
    render(<GlobalError error={new Error("boom")} reset={vi.fn()} />, { container: document });

    expect(
      within(screen.getByRole("main")).getByRole("heading", { name: "VibeAudit hit an error" })
    ).toBeInTheDocument();
    expect(document.title).toBe("Error · VibeAudit");
  });
});
