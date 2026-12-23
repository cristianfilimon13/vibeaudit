import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CompareAuditsButton } from "@/components/redesign/primitives/compare-audits-button";

// [Bug] Compare audits stays clickable with fewer than two completed runs.
// Compare needs two COMPLETED runs. Under that, the button is disabled and
// says why: on hover, on keyboard focus, and to a screen reader.

// The Radix tooltip measures its arrow with ResizeObserver; jsdom has none.
beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

function compareButton(): HTMLElement {
  return screen.getByRole("button", { name: "Compare audits" });
}

describe("CompareAuditsButton", () => {
  it("links to the domain comparison with one completed audit", () => {
    const domainCompareHref = "/projects/alpha-app/runs/2026-11-24/domains/accessibility/compare";
    render(
      <CompareAuditsButton
        projectSlug="alpha-app"
        completedRunCount={1}
        domainCompareHref={domainCompareHref}
      />
    );

    const link = screen.getByRole("link", { name: "Compare audits" });
    expect(link).toHaveAttribute("href", domainCompareHref);
    expect(link).not.toHaveAttribute("aria-disabled");
  });

  it("links to the compare picker when the project has two completed audits", () => {
    render(<CompareAuditsButton projectSlug="alpha-app" completedRunCount={2} />);

    expect(screen.getByRole("link", { name: "Compare audits" })).toHaveAttribute(
      "href",
      "/projects/alpha-app/compare"
    );
    expect(screen.queryByRole("button", { name: "Compare audits" })).not.toBeInTheDocument();
  });

  it.each([
    [0, "This project has none yet."],
    [1, "This project has 1."],
  ])("is disabled with %i completed audits and says why", (count, detail) => {
    render(<CompareAuditsButton projectSlug="alpha-app" completedRunCount={count} />);

    expect(screen.queryByRole("link", { name: "Compare audits" })).not.toBeInTheDocument();
    const button = compareButton();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(
      expect.stringContaining("Compare needs two completed audits.")
    );
    expect(button).toHaveAccessibleDescription(expect.stringContaining(detail));
  });

  // The surprise behind the report: a domain re-audit re-scores the audit in
  // place, so the user expected a second audit that does not exist.
  it("says a domain re-audit updates the audit instead of adding one", () => {
    render(<CompareAuditsButton projectSlug="alpha-app" completedRunCount={1} />);

    expect(compareButton()).toHaveAccessibleDescription(
      expect.stringContaining("A domain re-audit updates that audit; it doesn't add a new one.")
    );
  });

  it("shows the reason in a tooltip on hover", async () => {
    render(<CompareAuditsButton projectSlug="alpha-app" completedRunCount={1} />);

    fireEvent.pointerMove(compareButton());

    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Compare needs two completed audits."
    );
  });

  it("shows the reason in a tooltip on keyboard focus", async () => {
    render(<CompareAuditsButton projectSlug="alpha-app" completedRunCount={1} />);

    act(() => compareButton().focus());

    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Compare needs two completed audits."
    );
  });
});
