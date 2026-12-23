import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPathname = vi.hoisted(() => vi.fn());
const sidebar = vi.hoisted(() => ({ open: true }));

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname(),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next-auth/react", () => ({
  signOut: vi.fn(),
}));

vi.mock("@/components/active-runs/global-running-indicator", () => ({
  GlobalRunningIndicator: () => null,
}));

vi.mock("@/components/redesign/chrome/sidebar-context", () => ({
  useSidebarChrome: () => ({
    toggle: vi.fn(),
    setOpen: vi.fn(),
    open: sidebar.open,
  }),
  useSidebar: () => ({
    toggle: vi.fn(),
    setOpen: vi.fn(),
    open: sidebar.open,
    context: { kind: null },
    setContext: vi.fn(),
  }),
}));

vi.mock("@/components/layout/theme-toggle", () => ({
  ThemeToggle: () => <button type="button">Theme</button>,
}));

vi.mock("@/components/redesign/chrome/sidebar-projects", () => ({
  SidebarProjects: () => <div>Project list</div>,
}));

vi.mock("@/components/redesign/chrome/sidebar-slot-domains", () => ({
  SidebarSlotDomains: () => null,
}));

vi.mock("@/components/redesign/chrome/sidebar-slot-findings", () => ({
  SidebarSlotFindings: () => null,
}));

vi.mock("@/components/redesign/chrome/sidebar-slot-audits", () => ({
  SidebarSlotAudits: () => null,
}));

import { Rail } from "@/components/redesign/chrome/rail";
import { SidebarPanel } from "@/components/redesign/chrome/sidebar-panel";

beforeEach(() => {
  vi.clearAllMocks();
  mockPathname.mockReturnValue("/dashboard");
  sidebar.open = true;
});

describe("accessibility chrome", () => {
  it("marks only the active rail link as the current page", () => {
    render(<Rail user={{ name: "Ada Lovelace", email: "ada@example.com" }} />);

    expect(screen.getByRole("link", { name: "Runs" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("link", { name: "Projects" })).not.toHaveAttribute(
      "aria-current"
    );
    expect(screen.getByRole("link", { name: "Settings" })).not.toHaveAttribute(
      "aria-current"
    );
  });

  it("keeps nested project routes current under the Projects rail item", () => {
    mockPathname.mockReturnValue("/projects/demo/runs/run-1");

    render(<Rail user={{ name: "Ada Lovelace", email: "ada@example.com" }} />);

    expect(screen.getByRole("link", { name: "Projects" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("link", { name: "Runs" })).not.toHaveAttribute(
      "aria-current"
    );
  });

  it("labels the sidebar search input and keeps a visible focus ring token", () => {
    render(<SidebarPanel projects={[]} user={{ name: "Ada Lovelace", email: "ada@example.com" }} />);

    const search = screen.getByRole("textbox", { name: "Search projects" });
    expect(search).toHaveAttribute("id", "redesign-sidebar-search");
    expect(search).toHaveClass("focus-visible:ring-[3px]");
    expect(search).toHaveClass("focus-visible:ring-ring/50");
  });

  // aria-hidden alone leaves the collapsed panel's links, buttons
  // and search input in the tab order.
  it("takes the collapsed sidebar out of the tab order", () => {
    sidebar.open = false;
    const { container } = render(
      <SidebarPanel projects={[]} user={{ name: "Ada Lovelace", email: "ada@example.com" }} />
    );

    // An aria-hidden element has no accessible name, so the query is by selector.
    const panel = container.querySelector('aside[aria-label="Project context"]');
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(panel).toHaveAttribute("inert");
  });

  it("keeps the open sidebar reachable", () => {
    render(<SidebarPanel projects={[]} user={{ name: "Ada Lovelace", email: "ada@example.com" }} />);

    const panel = screen.getByRole("complementary", { name: "Project context" });
    expect(panel).not.toHaveAttribute("inert");
  });

  // The toggle must say whether the panel is open.
  it.each([
    [true, "true"],
    [false, "false"],
  ])("exposes the sidebar toggle's state when open is %s", (open, expanded) => {
    sidebar.open = open;
    render(<Rail user={{ name: "Ada Lovelace", email: "ada@example.com" }} />);

    expect(screen.getByRole("button", { name: "Toggle sidebar" })).toHaveAttribute(
      "aria-expanded",
      expanded
    );
  });
});
