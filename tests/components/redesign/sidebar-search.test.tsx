import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SidebarProject } from "@/lib/redesign/sidebar-types";

// The sidebar holds at most 8 projects (`take: 8` in getSidebarProjects), so the
// search filters that list and hands the full search to /projects?search=.
const push = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/dashboard",
}));

vi.mock("next-auth/react", () => ({
  signOut: vi.fn(),
}));

vi.mock("@/components/layout/theme-toggle", () => ({
  ThemeToggle: () => <button type="button">Theme</button>,
}));

vi.mock("@/components/active-runs/project-running-badge", () => ({
  ProjectRunningBadge: () => null,
}));

import { SidebarProvider } from "@/components/redesign/chrome/sidebar-context";
import { SidebarPanel } from "@/components/redesign/chrome/sidebar-panel";
import { SidebarProjects } from "@/components/redesign/chrome/sidebar-projects";

const storageKey = "vibeaudit:sidebar:open";

// Node 22+ leaks an incomplete globalThis.localStorage into window in jsdom.
// Replace it with a minimal in-memory Storage so the sidebar open state works.
function installLocalStorageStub() {
  const store = new Map<string, string>();
  const stub: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
    key: (index) => Array.from(store.keys())[index] ?? null,
  };
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: stub,
  });
}

const NAMES = [
  "Alpha API",
  "Beta Web",
  "Gamma CLI",
  "Delta Jobs",
  "Epsilon Docs",
  "Zeta Mobile",
  "Eta Admin",
  "Theta Billing",
];

const PROJECTS: SidebarProject[] = NAMES.map((name, index) => ({
  id: `p-${index}`,
  name,
  href: `/projects/p-${index}`,
  coverage: null,
  grade: "B",
  findingCount: index,
}));

function projectLinkNames(): string[] {
  return screen
    .queryAllByRole("link")
    .map((link) => link.textContent ?? "")
    .filter((text) => NAMES.some((name) => text.includes(name)))
    .map((text) => NAMES.find((name) => text.includes(name))!);
}

// A collapsed panel is aria-hidden, so its input is out of the accessibility
// tree until the panel opens: `hidden` lets the query reach it anyway.
function renderPanel({ hidden = false }: { hidden?: boolean } = {}) {
  render(
    <SidebarProvider>
      <SidebarPanel
        projects={PROJECTS}
        user={{ name: "Ada Lovelace", email: "ada@example.com" }}
      />
    </SidebarProvider>
  );
  return screen.getByRole("textbox", { hidden, name: "Search projects" }) as HTMLInputElement;
}

beforeEach(() => {
  installLocalStorageStub();
  push.mockReset();
});

afterEach(() => {
  window.localStorage.clear();
});

describe("SidebarProjects filter", () => {
  it("shows every project for an empty query", () => {
    render(<SidebarProjects projects={PROJECTS} query="" />);

    expect(projectLinkNames()).toEqual(NAMES);
  });

  it("keeps only the projects whose name contains the query", () => {
    render(<SidebarProjects projects={PROJECTS} query="alp" />);

    expect(projectLinkNames()).toEqual(["Alpha API"]);
  });

  it("matches case-insensitively on the trimmed query", () => {
    render(<SidebarProjects projects={PROJECTS} query="  ALP  " />);

    expect(projectLinkNames()).toEqual(["Alpha API"]);
  });

  it("offers the full search when no recent project matches", () => {
    render(<SidebarProjects projects={PROJECTS} query="zzzz" />);

    expect(projectLinkNames()).toEqual([]);
    expect(screen.getByText("No recent project matches.")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: 'Search all projects for "zzzz"' })
    ).toHaveAttribute("href", "/projects?search=zzzz");
  });

  it("offers the full search under partial matches too, since older projects can match", () => {
    render(<SidebarProjects projects={PROJECTS} query="alp" />);

    expect(projectLinkNames()).toEqual(["Alpha API"]);
    expect(screen.queryByText("No recent project matches.")).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: 'Search all projects for "alp"' })
    ).toHaveAttribute("href", "/projects?search=alp");
  });

  it("shows no full-search link without a query", () => {
    render(<SidebarProjects projects={PROJECTS} query="  " />);

    expect(screen.queryByRole("link", { name: /^Search all projects/ })).not.toBeInTheDocument();
  });

  it("encodes the query in the full-search link", () => {
    render(<SidebarProjects projects={PROJECTS} query=" a&b c " />);

    expect(
      screen.getByRole("link", { name: 'Search all projects for "a&b c"' })
    ).toHaveAttribute("href", "/projects?search=" + encodeURIComponent("a&b c"));
  });

  it("keeps the no-projects line when the user has no projects", () => {
    render(<SidebarProjects projects={[]} query="alp" />);

    expect(
      screen.getByText("No projects yet. Connect a repo to run your first audit.")
    ).toBeInTheDocument();
    expect(screen.queryByText("No recent project matches.")).not.toBeInTheDocument();
  });
});

describe("SidebarPanel search input", () => {
  it("keeps the id, the label and the ⌘K hint", () => {
    const input = renderPanel();

    expect(input).toHaveAttribute("id", "redesign-sidebar-search");
    expect(input.placeholder).toContain("⌘K");
  });

  it("filters the sidebar list as the user types", () => {
    const input = renderPanel();
    const list = screen.getByRole("complementary", { name: "Project context" });

    fireEvent.change(input, { target: { value: "alp" } });

    expect(input.value).toBe("alp");
    expect(projectLinkNames()).toEqual(["Alpha API"]);

    fireEvent.change(input, { target: { value: "zzzz" } });

    expect(projectLinkNames()).toEqual([]);
    expect(within(list).getByText("No recent project matches.")).toBeInTheDocument();
    expect(
      within(list).getByRole("link", { name: 'Search all projects for "zzzz"' })
    ).toHaveAttribute("href", "/projects?search=zzzz");
  });

  it("opens the full search on Enter with the trimmed query", () => {
    const input = renderPanel();

    fireEvent.change(input, { target: { value: "  alp  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith("/projects?search=alp");
  });

  it("encodes the query it sends on Enter", () => {
    const input = renderPanel();

    fireEvent.change(input, { target: { value: "a&b c" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(push).toHaveBeenCalledWith("/projects?search=" + encodeURIComponent("a&b c"));
  });

  it("does nothing on Enter when the input is empty or blank", () => {
    const input = renderPanel();

    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(push).not.toHaveBeenCalled();
  });

  it("clears the input on Escape", () => {
    const input = renderPanel();

    fireEvent.change(input, { target: { value: "alp" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(input.value).toBe("");
    expect(projectLinkNames()).toEqual(NAMES);
    expect(push).not.toHaveBeenCalled();
  });

  it("opens the collapsed panel on ⌘K and focuses the input", () => {
    window.localStorage.setItem(storageKey, "false");
    const input = renderPanel({ hidden: true });
    // A hidden node has no accessible name, so the role query cannot find it.
    const panel = screen.getByLabelText("Project context", { selector: "aside" });

    expect(panel).toHaveAttribute("aria-hidden", "true");

    fireEvent.keyDown(window, { key: "k", metaKey: true });

    expect(panel).toHaveAttribute("aria-hidden", "false");
    expect(document.activeElement).toBe(input);
  });
});
