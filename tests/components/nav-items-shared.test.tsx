import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// The desktop Rail and the phone MobileNav must read one shared list. A
// sentinel list proves it: a shell that keeps its own copy never shows it.
vi.mock("@/components/redesign/chrome/nav-items", async () => {
  const { Flag } = await import("lucide-react");
  return {
    navItems: [
      { href: "/sentinel-one", label: "Sentinel one", icon: Flag },
      { href: "/sentinel-two", label: "Sentinel two", icon: Flag },
    ],
  };
});

vi.mock("next/navigation", () => ({
  usePathname: () => "/sentinel-one",
}));

vi.mock("next-auth/react", () => ({ signOut: vi.fn() }));

vi.mock("@/components/active-runs/global-running-indicator", () => ({
  GlobalRunningIndicator: () => null,
}));

vi.mock("@/components/redesign/chrome/sidebar-context", () => ({
  useSidebarChrome: () => ({ toggle: vi.fn(), setOpen: vi.fn(), open: true }),
}));

vi.mock("@/components/layout/theme-toggle", () => ({
  ThemeToggle: () => <button type="button">Theme</button>,
}));

import { MobileNav } from "@/components/layout/mobile-nav";
import { Rail } from "@/components/redesign/chrome/rail";

const user = { name: "Ada Lovelace", email: "ada@example.com" };
const SENTINELS = [
  ["Sentinel one", "/sentinel-one"],
  ["Sentinel two", "/sentinel-two"],
] as const;

describe("navItems is the one list both shells render", () => {
  it("the desktop Rail renders the shared list", () => {
    render(<Rail user={user} />);

    const nav = within(screen.getByRole("complementary", { name: "Primary navigation" }));
    for (const [label, href] of SENTINELS) {
      expect(nav.getByRole("link", { name: label })).toHaveAttribute("href", href);
    }
    expect(nav.queryByRole("link", { name: "Projects" })).toBeNull();
  });

  it("the phone MobileNav renders the shared list", () => {
    render(<MobileNav user={user} />);
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));

    const nav = within(screen.getByRole("navigation", { name: "Primary" }));
    expect(nav.getAllByRole("link").map((link) => link.textContent)).toEqual(
      SENTINELS.map(([label]) => label)
    );
    expect(nav.getByRole("link", { name: "Sentinel two" })).toHaveAttribute(
      "href",
      "/sentinel-two"
    );
  });
});
