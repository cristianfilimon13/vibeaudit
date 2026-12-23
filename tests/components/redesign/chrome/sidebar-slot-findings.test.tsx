import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SidebarSlotFindings } from "@/components/redesign/chrome/sidebar-slot-findings";

// A sidebar finding row shows the severity dot and the title. The finding id is
// a database CUID: it means nothing to the user and it eats the row width, so
// it stays out of the visible text. The id still drives the link anchor.

const FINDING_ID = "cmwvk5mz2006qax1biw31qgki";

describe("SidebarSlotFindings", () => {
  it("shows the finding title without the raw database id", () => {
    render(
      <SidebarSlotFindings
        items={[
          {
            id: FINDING_ID,
            severity: "HIGH",
            title: "Icons load without a fallback",
            href: `#finding-${FINDING_ID}`,
          },
        ]}
      />
    );

    const link = screen.getByRole("link");
    expect(link.textContent).toContain("Icons load without a fallback");
    expect(link.textContent).not.toContain(FINDING_ID);
  });

  it("keeps the id in the link anchor", () => {
    render(
      <SidebarSlotFindings
        items={[
          {
            id: FINDING_ID,
            severity: "HIGH",
            title: "Icons load without a fallback",
            href: `#finding-${FINDING_ID}`,
          },
        ]}
      />
    );

    expect(screen.getByRole("link").getAttribute("href")).toBe(`#finding-${FINDING_ID}`);
  });

  it("shows a finding without an href as plain text, without the id", () => {
    const { container } = render(
      <SidebarSlotFindings
        items={[{ id: FINDING_ID, severity: "LOW", title: "Unused export" }]}
      />
    );

    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toContain("Unused export");
    expect(container.textContent).not.toContain(FINDING_ID);
  });
});

// A11y H-04: the severity was only a coloured dot. A visible letter and a
// spoken word carry it for people who cannot tell the colours apart.
describe("SidebarSlotFindings, severity without colour", () => {
  it("hides the colour dot from assistive technology", () => {
    const { container } = render(
      <SidebarSlotFindings items={[{ id: FINDING_ID, severity: "HIGH", title: "Icons", href: "#f" }]} />
    );

    expect(container.querySelector(".bg-severity-high")).toHaveAttribute("aria-hidden", "true");
  });

  it("says the severity in words before the title", () => {
    render(
      <SidebarSlotFindings items={[{ id: FINDING_ID, severity: "HIGH", title: "Icons", href: "#f" }]} />
    );

    expect(screen.getByRole("link", { name: "High: Icons" })).toBeInTheDocument();
    expect(screen.getByText("High:")).toHaveClass("sr-only");
  });

  it.each([
    ["CRITICAL", "C"],
    ["HIGH", "H"],
    ["MEDIUM", "M"],
    ["LOW", "L"],
    ["INFO", "I"],
  ])("shows %s as the letter %s, once, for sighted users only", (severity, letter) => {
    render(
      <SidebarSlotFindings items={[{ id: FINDING_ID, severity, title: "Icons", href: "#f" }]} />
    );

    const marks = screen.getAllByText(letter);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveAttribute("aria-hidden", "true");
    expect(marks[0]).toHaveClass("font-mono");
  });

  it("reads an unknown severity as info", () => {
    render(
      <SidebarSlotFindings items={[{ id: FINDING_ID, severity: "WEIRD", title: "Icons", href: "#f" }]} />
    );

    expect(screen.getByRole("link", { name: "Info: Icons" })).toBeInTheDocument();
  });
});

// A11y M-02: the active finding was styled only.
describe("SidebarSlotFindings, current finding", () => {
  it("marks only the active finding's link as the current page", () => {
    render(
      <SidebarSlotFindings
        activeFindingId="b"
        items={[
          { id: "a", severity: "LOW", title: "First", href: "#finding-a" },
          { id: "b", severity: "LOW", title: "Second", href: "#finding-b" },
        ]}
      />
    );

    expect(screen.getByRole("link", { name: /Second/ })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: /First/ })).not.toHaveAttribute("aria-current");
  });
});

// A11y M-08, review round 3: a hash-only Link navigates through
// history.pushState, which fires no hashchange. The page learns about the pick
// from the slot itself.
describe("SidebarSlotFindings, a picked finding", () => {
  const items = [
    { id: FINDING_ID, severity: "HIGH", title: "Icons", href: `#finding-${FINDING_ID}` },
  ];

  it("tells the page which finding the user picked", () => {
    const onSelect = vi.fn();
    render(<SidebarSlotFindings items={items} onSelect={onSelect} />);

    fireEvent.click(screen.getByRole("link"));

    expect(onSelect).toHaveBeenCalledWith(FINDING_ID);
  });

  it("leaves a click that opens a new tab to the browser", () => {
    const onSelect = vi.fn();
    render(<SidebarSlotFindings items={items} onSelect={onSelect} />);

    fireEvent.click(screen.getByRole("link"), { metaKey: true });

    expect(onSelect).not.toHaveBeenCalled();
  });
});
