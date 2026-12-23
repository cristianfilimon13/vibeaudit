import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPathname = vi.hoisted(() => vi.fn());
const signOutMock = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname(),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next-auth/react", () => ({ signOut: signOutMock }));

vi.mock("@/components/layout/theme-toggle", () => ({
  ThemeToggle: () => (
    <button type="button" data-testid="theme-toggle">
      Dark mode
    </button>
  ),
}));

import { MobileNav } from "@/components/layout/mobile-nav";
import { navItems } from "@/components/redesign/chrome/nav-items";

const user = { name: "Ada Lovelace", email: "ada@example.com" };

function menuButton() {
  return screen.getByRole("button", { name: "Menu" });
}

// The tray the menu button controls, found through aria-controls.
function menuPanel() {
  const id = menuButton().getAttribute("aria-controls");
  const panel = id ? document.getElementById(id) : null;
  if (!panel) throw new Error("menu panel not found");
  return panel;
}

function openMenu() {
  fireEvent.click(menuButton());
  return menuPanel();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPathname.mockReturnValue("/projects");
});

describe("MobileNav", () => {
  it("labels the menu button and flips aria-expanded from false to true", () => {
    render(<MobileNav user={user} />);

    const button = menuButton();
    expect(button).toHaveAttribute("aria-label", "Menu");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(menuPanel()).not.toBeVisible();

    fireEvent.click(button);

    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(menuPanel()).toBeVisible();
  });

  it("lists Projects, Runs, Settings in the navItems order", () => {
    render(<MobileNav user={user} />);

    const panel = openMenu();
    const nav = within(panel).getByRole("navigation", { name: "Primary" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((link) => link.textContent);

    expect(labels).toEqual(navItems.map((item) => item.label));
    expect(labels).toEqual(["Projects", "Runs", "Settings"]);
    expect(within(nav).getByRole("link", { name: "Runs" })).toHaveAttribute(
      "href",
      "/dashboard"
    );
  });

  it("marks the current section with aria-current", () => {
    mockPathname.mockReturnValue("/projects/demo/runs/run-1");
    render(<MobileNav user={user} />);

    const panel = openMenu();

    expect(within(panel).getByRole("link", { name: "Projects" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(within(panel).getByRole("link", { name: "Runs" })).not.toHaveAttribute(
      "aria-current"
    );
  });

  it("holds the ThemeToggle and the Sign out button, which signs out to the login page", () => {
    render(<MobileNav user={user} />);

    const panel = openMenu();

    expect(within(panel).getByTestId("theme-toggle")).toBeVisible();
    fireEvent.click(within(panel).getByRole("button", { name: "Sign out" }));

    expect(signOutMock).toHaveBeenCalledTimes(1);
    expect(signOutMock).toHaveBeenCalledWith({ redirectTo: "/auth/login" });
  });

  it("closes when the pathname changes", () => {
    const { rerender } = render(<MobileNav user={user} />);
    openMenu();
    expect(menuButton()).toHaveAttribute("aria-expanded", "true");

    mockPathname.mockReturnValue("/dashboard");
    rerender(<MobileNav user={user} />);

    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
    expect(menuPanel()).not.toBeVisible();
  });

  it("closes when a nav link is clicked, the current page included", () => {
    render(<MobileNav user={user} />);

    const panel = openMenu();
    fireEvent.click(within(panel).getByRole("link", { name: "Projects" }));

    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes when the logo link is clicked, on the page it links to too", () => {
    mockPathname.mockReturnValue("/dashboard");
    render(<MobileNav user={user} />);

    openMenu();
    fireEvent.click(screen.getByRole("link", { name: "VibeAudit" }));

    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
    expect(menuPanel()).not.toBeVisible();
  });

  it("closes on Escape and returns focus to the menu button", () => {
    render(<MobileNav user={user} />);

    const panel = openMenu();
    act(() => within(panel).getByRole("link", { name: "Settings" }).focus());
    fireEvent.keyDown(document, { key: "Escape" });

    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
    expect(menuButton()).toHaveFocus();
  });

  it("closes when focus leaves the header and the tray", () => {
    render(
      <>
        <MobileNav user={user} />
        <button type="button">Page action</button>
      </>
    );

    openMenu();
    act(() => screen.getByRole("button", { name: "Page action" }).focus());

    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("has no Domains, Findings or Audit runs slots", () => {
    render(<MobileNav user={user} />);

    const panel = openMenu();

    for (const label of [/domains/i, /findings/i, /audit runs/i]) {
      expect(within(panel).queryByText(label)).toBeNull();
    }
  });

  it("is hidden from md up, so the desktop shell does not change", () => {
    const { container } = render(<MobileNav user={user} />);

    expect(container.firstElementChild).toHaveClass("md:hidden");
  });

  it("takes the harness seams: initialOpen and a pathname override", () => {
    mockPathname.mockReturnValue("/visual-harness/mobile-shell");
    render(<MobileNav user={user} initialOpen pathname="/settings" />);

    expect(menuButton()).toHaveAttribute("aria-expanded", "true");
    expect(within(menuPanel()).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "aria-current",
      "page"
    );
  });
});
