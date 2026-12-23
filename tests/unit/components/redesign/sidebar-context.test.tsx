import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SidebarProvider,
  useSidebar,
  useSidebarChrome,
} from "@/components/redesign/chrome/sidebar-context";

const storageKey = "vibeaudit:sidebar:open";

// Node 22+ leaks an incomplete globalThis.localStorage into window in jsdom.
// Replace it with a minimal in-memory Storage so getItem/setItem/removeItem work.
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

beforeEach(() => {
  installLocalStorageStub();
});

afterEach(() => {
  window.localStorage.clear?.();
});

describe("useSidebar", () => {
  it("throws when used outside provider", () => {
    expect(() => renderHook(() => useSidebar())).toThrow(/SidebarProvider/);
  });

  it("throws when useSidebarChrome is called outside provider", () => {
    expect(() => renderHook(() => useSidebarChrome())).toThrow(/SidebarProvider/);
  });
});

describe("SidebarProvider", () => {
  it("defaults to open when no value is stored", () => {
    const { result } = renderHook(() => useSidebar(), {
      wrapper: ({ children }) => <SidebarProvider>{children}</SidebarProvider>,
    });
    expect(result.current.open).toBe(true);
  });

  it("hydrates open state from localStorage", () => {
    window.localStorage.setItem(storageKey, "false");
    const { result } = renderHook(() => useSidebar(), {
      wrapper: ({ children }) => <SidebarProvider>{children}</SidebarProvider>,
    });
    expect(result.current.open).toBe(false);
  });

  it("persists toggle and setOpen to localStorage", () => {
    const { result } = renderHook(() => useSidebar(), {
      wrapper: ({ children }) => <SidebarProvider>{children}</SidebarProvider>,
    });

    act(() => result.current.toggle());
    expect(window.localStorage.getItem(storageKey)).toBe("false");
    expect(result.current.open).toBe(false);

    act(() => result.current.setOpen(true));
    expect(window.localStorage.getItem(storageKey)).toBe("true");
    expect(result.current.open).toBe(true);
  });

  it("updates context state via setContext", () => {
    const { result } = renderHook(() => useSidebar(), {
      wrapper: ({ children }) => <SidebarProvider>{children}</SidebarProvider>,
    });

    expect(result.current.context).toEqual({ kind: null });
    act(() =>
      result.current.setContext({
        kind: "domains",
        items: [{ id: "d1", label: "Security", grade: "B", count: 3 }],
        activeDomainId: "d1",
      })
    );
    expect(result.current.context).toMatchObject({ kind: "domains", activeDomainId: "d1" });
  });

  it.each([
    ["Cmd+K", { metaKey: true }],
    ["Ctrl+K", { ctrlKey: true }],
  ])("only focuses the search input on %s when the panel is open", (_label, modifier) => {
    render(
      <SidebarProvider>
        <SearchPanelProbe />
        <button>other</button>
      </SidebarProvider>
    );

    fireEvent.keyDown(window, { key: "k", ...modifier });
    expect(document.activeElement).toBe(screen.getByTestId("search"));
    expect(screen.getByTestId("panel")).toHaveAttribute("aria-hidden", "false");
    expect(window.localStorage.getItem(storageKey)).toBeNull();
  });

  it.each([
    ["Cmd+K", { metaKey: true }],
    ["Ctrl+K", { ctrlKey: true }],
  ])("opens the collapsed panel on %s, then focuses the search input", (_label, modifier) => {
    window.localStorage.setItem(storageKey, "false");
    const panelHiddenAtFocus: Array<string | null> = [];
    render(
      <SidebarProvider>
        <SearchPanelProbe
          onSearchFocus={() =>
            panelHiddenAtFocus.push(
              screen.getByTestId("panel").getAttribute("aria-hidden")
            )
          }
        />
        <button>other</button>
      </SidebarProvider>
    );
    expect(screen.getByTestId("panel")).toHaveAttribute("aria-hidden", "true");

    fireEvent.keyDown(window, { key: "k", ...modifier });

    expect(screen.getByTestId("open")).toHaveTextContent("true");
    expect(window.localStorage.getItem(storageKey)).toBe("true");
    expect(document.activeElement).toBe(screen.getByTestId("search"));
    expect(panelHiddenAtFocus).toEqual(["false"]);
  });
});

// Stands in for the sidebar panel: aria-hidden while collapsed, like the real one.
function SearchPanelProbe({ onSearchFocus }: { onSearchFocus?: () => void }) {
  const { open } = useSidebarChrome();
  return (
    <div data-testid="panel" aria-hidden={!open}>
      <span data-testid="open">{String(open)}</span>
      <input id="redesign-sidebar-search" data-testid="search" onFocus={onSearchFocus} />
    </div>
  );
}
