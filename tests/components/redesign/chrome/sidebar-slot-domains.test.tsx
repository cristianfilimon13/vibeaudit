import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SidebarSlotDomains } from "@/components/redesign/chrome/sidebar-slot-domains";

// A sidebar domain row opens that domain in the latest completed run, like the
// Domains table on the project page. Without a completed run there is no page
// to open, so the row stays plain text.

describe("SidebarSlotDomains", () => {
  it("renders each domain with an href as a link to that href", () => {
    render(
      <SidebarSlotDomains
        items={[
          {
            id: "SECURITY",
            label: "Security",
            grade: "D",
            cleanupEffort: "L",
            count: 19,
            href: "/projects/alpha-app/runs/run-1-slug/domains/security",
          },
        ]}
      />
    );

    const link = screen.getByRole("link", { name: /Security/ });
    expect(link.getAttribute("href")).toBe(
      "/projects/alpha-app/runs/run-1-slug/domains/security"
    );
  });

  it("renders a domain without an href as plain text", () => {
    render(
      <SidebarSlotDomains
        items={[{ id: "SECURITY", label: "Security", grade: "D", count: 19 }]}
      />
    );

    expect(screen.getByText("Security")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  // A11y M-02: the active domain was styled only.
  it("marks only the active domain's link as the current page", () => {
    render(
      <SidebarSlotDomains
        activeDomainId="PERFORMANCE"
        items={[
          { id: "SECURITY", label: "Security", grade: "D", count: 19, href: "/d/security" },
          { id: "PERFORMANCE", label: "Performance", grade: "B", count: 4, href: "/d/performance" },
        ]}
      />
    );

    expect(screen.getByRole("link", { name: /Performance/ })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: /Security/ })).not.toHaveAttribute("aria-current");
  });

  // A11y M-03: the skeleton had no text, so a screen reader met a blank slot.
  it("announces the loading skeleton and hides its blocks", () => {
    render(<SidebarSlotDomains />);

    const status = screen.getByRole("status", { name: "Loading" });
    expect(status.children.length).toBeGreaterThan(0);
    for (const block of Array.from(status.children)) {
      expect(block).toHaveAttribute("aria-hidden", "true");
    }
  });
});
