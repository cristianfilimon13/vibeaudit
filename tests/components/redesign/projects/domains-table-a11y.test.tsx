import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  DomainsTable,
  type DomainsTableRow,
} from "@/components/redesign/projects/domains-table";

// A11y M-07 (2026-11-28 audit): a domain row was a `<tr tabIndex onClick
// onKeyDown>` with no link or button inside, so a screen reader found no
// control, and a link-like row could not be opened in a new tab. Now the
// domain cell holds the control: a link when the row navigates, a toggle
// button when it selects. M-04: the "Re-auditing…" explanation lived only in
// `title`.

const zero = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

const ROWS: DomainsTableRow[] = [
  { domain: "SECURITY", label: "Security", grade: "D", severityCounts: { ...zero, HIGH: 2 } },
  { domain: "TESTING", label: "Testing", grade: "B", severityCounts: { ...zero, LOW: 1 } },
];

function row(domain: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`tr[data-domain="${domain}"]`);
  if (!found) throw new Error(`No row for ${domain}`);
  return found;
}

describe("DomainsTable rows that navigate (hrefFor)", () => {
  const hrefFor = (domain: string) => `/runs/r1/domains/${domain.toLowerCase()}`;

  it("puts a link named by the domain label in the domain cell", () => {
    render(<DomainsTable rows={ROWS} hrefFor={hrefFor} />);

    expect(screen.getByRole("link", { name: "Security" })).toHaveAttribute(
      "href",
      "/runs/r1/domains/security"
    );
    expect(screen.getByRole("link", { name: "Testing" })).toHaveAttribute(
      "href",
      "/runs/r1/domains/testing"
    );
    expect(within(row("SECURITY")).getByRole("link")).toBeInTheDocument();
  });

  it("stretches the link over the whole row", () => {
    render(<DomainsTable rows={ROWS} hrefFor={hrefFor} />);

    const link = screen.getByRole("link", { name: "Security" });
    expect(link.className).toContain("after:absolute");
    expect(link.className).toContain("after:inset-0");
    // The row is the containing block of the stretched pseudo-element.
    expect(row("SECURITY").className).toMatch(/(^|\s)relative(\s|$)/);
  });

  it("keeps keyboard focus visible on the link", () => {
    render(<DomainsTable rows={ROWS} hrefFor={hrefFor} />);

    const link = screen.getByRole("link", { name: "Security" });
    expect(link.className).toContain("focus-visible:after:ring-2");
  });

  it("takes the row out of the tab order and drops its click handler", () => {
    const onOpen = vi.fn();
    render(<DomainsTable rows={ROWS} hrefFor={hrefFor} onOpen={onOpen} />);

    const securityRow = row("SECURITY");
    expect(securityRow).not.toHaveAttribute("tabindex");
    fireEvent.click(securityRow);
    fireEvent.keyDown(securityRow, { key: "Enter" });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("prefers the link over the button when both are given", () => {
    render(<DomainsTable rows={ROWS} hrefFor={hrefFor} onOpen={vi.fn()} />);

    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("falls back to the button for a row with no href", () => {
    const onOpen = vi.fn();
    render(
      <DomainsTable
        rows={ROWS}
        hrefFor={(domain) => (domain === "SECURITY" ? hrefFor(domain) : undefined)}
        onOpen={onOpen}
      />
    );

    expect(screen.getByRole("link", { name: "Security" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Testing" }));
    expect(onOpen).toHaveBeenCalledWith("TESTING");
  });

  it("keeps the arrow decorative", () => {
    render(<DomainsTable rows={ROWS} hrefFor={hrefFor} />);

    const arrow = row("SECURITY").querySelector("td:last-child svg");
    expect(arrow).not.toBeNull();
    expect(arrow).toHaveAttribute("aria-hidden", "true");
  });
});

describe("DomainsTable rows that select (onOpen only)", () => {
  it("puts a toggle button named by the domain label in the domain cell", () => {
    render(<DomainsTable rows={ROWS} onOpen={vi.fn()} selectedDomain="TESTING" />);

    const security = screen.getByRole("button", { name: "Security" });
    const testing = screen.getByRole("button", { name: "Testing" });
    expect(security).toHaveAttribute("type", "button");
    expect(security).toHaveAttribute("aria-pressed", "false");
    expect(testing).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("selects the domain when the button is pressed", () => {
    const onOpen = vi.fn();
    render(<DomainsTable rows={ROWS} onOpen={onOpen} />);

    fireEvent.click(screen.getByRole("button", { name: "Security" }));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("SECURITY");
  });

  it("stretches the button over the row and keeps focus visible", () => {
    render(<DomainsTable rows={ROWS} onOpen={vi.fn()} />);

    const button = screen.getByRole("button", { name: "Security" });
    expect(button.className).toContain("after:absolute");
    expect(button.className).toContain("after:inset-0");
    expect(button.className).toContain("focus-visible:after:ring-2");
    expect(row("SECURITY").className).toMatch(/(^|\s)relative(\s|$)/);
  });

  it("takes the row out of the tab order and drops its handlers", () => {
    const onOpen = vi.fn();
    render(<DomainsTable rows={ROWS} onOpen={onOpen} />);

    const securityRow = row("SECURITY");
    expect(securityRow).not.toHaveAttribute("tabindex");
    fireEvent.click(securityRow);
    fireEvent.keyDown(securityRow, { key: "Enter" });
    fireEvent.keyDown(securityRow, { key: " " });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps the arrow decorative", () => {
    render(<DomainsTable rows={ROWS} onOpen={vi.fn()} />);

    const arrow = row("SECURITY").querySelector("td:last-child svg");
    expect(arrow).not.toBeNull();
    expect(arrow).toHaveAttribute("aria-hidden", "true");
  });
});

describe("DomainsTable rows with no action", () => {
  it("renders plain text with no link, button, tab stop or arrow", () => {
    render(<DomainsTable rows={ROWS} />);

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(row("SECURITY")).not.toHaveAttribute("tabindex");
    expect(row("SECURITY").querySelector("td:last-child svg")).toBeNull();
    expect(screen.getByText("Security")).toBeInTheDocument();
  });

  it("treats an hrefFor that returns nothing as no action", () => {
    render(<DomainsTable rows={ROWS} hrefFor={() => undefined} />);

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("DomainsTable re-audit badge", () => {
  const reauditing: DomainsTableRow[] = [{ ...ROWS[0], reauditing: true }, ROWS[1]];

  it("explains the badge in text a screen reader reads, not only in title", () => {
    render(<DomainsTable rows={reauditing} onOpen={vi.fn()} />);

    const badge = within(row("SECURITY")).getByText("Re-auditing…");
    const explanation = within(badge).getByText(
      /The previous result shows until the re-audit finishes\./
    );
    expect(explanation).toHaveClass("sr-only");
    expect(within(row("TESTING")).queryByText("Re-auditing…")).toBeNull();
  });
});
