import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The URL is the source of the Projects search. This store stands in for the
// Next.js router: `useSearchParams` reads it, and `window.history.replaceState`
// writes it, the way Next 16 syncs native history calls into the router
// (node_modules/next/dist/docs/01-app/01-getting-started/04-linking-and-navigating.md).
const urlStore = vi.hoisted(() => {
  let search = "";
  const listeners = new Set<() => void>();
  return {
    get: () => search,
    set(next: string) {
      search = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

const setContext = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useSearchParams: () =>
      new URLSearchParams(
        useSyncExternalStore(urlStore.subscribe, urlStore.get, urlStore.get)
      ),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
    usePathname: () => "/projects",
  };
});

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext }),
}));

vi.mock("@/components/active-runs/project-running-badge", () => ({
  ProjectRunningBadge: () => null,
}));

import ProjectsPage from "@/app/(dashboard)/projects/page";

interface ProjectFixture {
  id: string;
  slug: string;
  name: string;
}

const ALPHA: ProjectFixture = { id: "p-alpha", slug: "alpha-app", name: "Alpha App" };
const BETA: ProjectFixture = { id: "p-beta", slug: "beta-app", name: "Beta App" };
const GAMMA: ProjectFixture = { id: "p-gamma", slug: "gamma-app", name: "Gamma App" };

function project(p: ProjectFixture) {
  return {
    ...p,
    repoPath: `/repos/${p.slug}`,
    branch: "main",
    description: null,
    overallGrade: "B",
    overallCleanupEffort: null,
    score: 80,
    latestRunStatus: "COMPLETED",
    lastCompletedAt: "2026-11-01T10:00:00.000Z",
    findingCount: 3,
    severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 1, LOW: 1, INFO: 0 },
    runsCount: 2,
    auditRuns: [],
  };
}

function listResponse(projects: ProjectFixture[]): Response {
  return new Response(
    JSON.stringify({
      data: projects.map(project),
      pagination: { page: 1, limit: 20, total: projects.length, totalPages: 1 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

type Reply = () => Promise<Response>;

const fetchMock = vi.fn();
let replies: Record<string, Reply> = {};

function searchOf(input: unknown): string {
  return new URL(String(input)).searchParams.get("search") ?? "";
}

function fetchedSearches(): string[] {
  return fetchMock.mock.calls.map(([input]) => searchOf(input));
}

function setUrl(path: string) {
  window.history.replaceState(null, "", path);
}

const nativeReplaceState = window.history.replaceState;

// Node 22+ leaks an incomplete globalThis.localStorage into window in jsdom.
// Replace it with a minimal in-memory Storage (same stub as sidebar-context.test.tsx).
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
  fetchMock.mockReset();
  replies = {
    "": () => Promise.resolve(listResponse([ALPHA, BETA, GAMMA])),
    alpha: () => Promise.resolve(listResponse([ALPHA])),
    beta: () => Promise.resolve(listResponse([BETA])),
    gamma: () => Promise.resolve(listResponse([GAMMA])),
    zzzz: () => Promise.resolve(listResponse([])),
  };
  fetchMock.mockImplementation((input: unknown) => {
    const reply = replies[searchOf(input)];
    if (!reply) throw new Error(`No reply for ${String(input)}`);
    return reply();
  });
  vi.stubGlobal("fetch", fetchMock);

  // Mirror the Next.js router patch: a native replaceState updates the URL that
  // useSearchParams reads.
  window.history.replaceState = function replaceState(
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) {
    nativeReplaceState.call(window.history, data, unused, url);
    urlStore.set(window.location.search);
  };
  setUrl("/projects");
  installLocalStorageStub();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState = nativeReplaceState;
  vi.unstubAllGlobals();
});

describe("Projects page search source", () => {
  it("filters with the search param from the URL", async () => {
    setUrl("/projects?search=alpha");
    render(<ProjectsPage />);

    expect(await screen.findByText("Alpha App")).toBeInTheDocument();
    expect(fetchedSearches()).toEqual(["alpha"]);
    expect(screen.getByPlaceholderText("Search projects by name or path…")).toHaveValue("alpha");
  });

  it("refetches when the search param changes while the page is mounted", async () => {
    setUrl("/projects?search=alpha");
    render(<ProjectsPage />);
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();

    // A router.push("/projects?search=beta") from the sidebar lands here as a
    // new search param value.
    act(() => {
      urlStore.set("?search=beta");
    });

    expect(await screen.findByText("Beta App")).toBeInTheDocument();
    expect(screen.queryByText("Alpha App")).not.toBeInTheDocument();
    expect(fetchedSearches()).toEqual(["alpha", "beta"]);
    expect(screen.getByPlaceholderText("Search projects by name or path…")).toHaveValue("beta");
  });

  it("writes the toolbar search to the URL with replaceState, without history entries", async () => {
    render(<ProjectsPage />);
    expect(await screen.findByText("Gamma App")).toBeInTheDocument();

    const historyLength = window.history.length;
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");
    const input = screen.getByPlaceholderText("Search projects by name or path…");

    fireEvent.change(input, { target: { value: "gamma" } });

    expect(replaceSpy).toHaveBeenCalled();
    expect(new URL(window.location.href).searchParams.get("search")).toBe("gamma");
    expect(input).toHaveValue("gamma");
    await waitFor(() => expect(fetchedSearches()).toEqual(["", "gamma"]));
    await waitFor(() => expect(screen.queryByText("Alpha App")).not.toBeInTheDocument());
    expect(screen.getByText("Gamma App")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "" } });

    expect(new URL(window.location.href).searchParams.has("search")).toBe(false);
    await waitFor(() => expect(fetchedSearches()).toEqual(["", "gamma", ""]));
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(window.history.length).toBe(historyLength);
  });
});

describe.each(["cards", "table"] as const)("Projects page states in %s view", (view) => {
  beforeEach(() => {
    window.localStorage.setItem("vibeaudit:projects:view", view);
  });

  it("shows an error, not the previous results, when the next search fails over HTTP", async () => {
    replies.beta = () => Promise.resolve(new Response("boom", { status: 500 }));
    setUrl("/projects?search=alpha");
    render(<ProjectsPage />);
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();

    act(() => {
      urlStore.set("?search=beta");
    });

    expect(await screen.findByText("Couldn't load projects.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText("Alpha App")).not.toBeInTheDocument();
    expect(screen.queryByText("No projects yet — add your first to start auditing.")).not.toBeInTheDocument();
    expect(screen.queryByText("No projects match this search.")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Search projects by name or path…")).toHaveValue("beta");
  });

  it("shows an error, not the previous results, when the next search fails on the network", async () => {
    replies.beta = () => Promise.reject(new TypeError("Failed to fetch"));
    setUrl("/projects?search=alpha");
    render(<ProjectsPage />);
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();

    act(() => {
      urlStore.set("?search=beta");
    });

    expect(await screen.findByText("Couldn't load projects.")).toBeInTheDocument();
    expect(screen.queryByText("Alpha App")).not.toBeInTheDocument();
    expect(screen.queryByText("No projects yet — add your first to start auditing.")).not.toBeInTheDocument();

    replies.beta = () => Promise.resolve(listResponse([BETA]));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Beta App")).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load projects.")).not.toBeInTheDocument();
    expect(fetchedSearches()).toEqual(["alpha", "beta", "beta"]);
  });

  it("says no project matches an empty search result, and clears the search", async () => {
    setUrl("/projects?search=zzzz");
    render(<ProjectsPage />);

    expect(await screen.findByText("No projects match this search.")).toBeInTheDocument();
    expect(screen.queryByText("No projects yet — add your first to start auditing.")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));

    expect(new URL(window.location.href).searchParams.has("search")).toBe(false);
    expect(screen.getByPlaceholderText("Search projects by name or path…")).toHaveValue("");
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();
    expect(fetchedSearches()).toEqual(["zzzz", ""]);
  });

  it("says there are no projects yet only when no search is set", async () => {
    replies[""] = () => Promise.resolve(listResponse([]));
    render(<ProjectsPage />);

    expect(
      await screen.findByText("No projects yet — add your first to start auditing.")
    ).toBeInTheDocument();
    expect(screen.queryByText("No projects match this search.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
  });

  it("does not say there are no projects while a cleared search loads", async () => {
    setUrl("/projects?search=zzzz");
    render(<ProjectsPage />);
    expect(await screen.findByText("No projects match this search.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));

    // The empty result belongs to "zzzz", not to the cleared search.
    expect(
      screen.queryByText("No projects yet — add your first to start auditing.")
    ).not.toBeInTheDocument();
    expect(screen.queryByText("No projects match this search.")).not.toBeInTheDocument();
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();
  });

  it("shows no count or severity summary from the previous search while the next one loads", async () => {
    let releaseAlpha: () => void = () => {};
    replies.alpha = () =>
      new Promise<Response>((resolve) => {
        releaseAlpha = () => resolve(listResponse([ALPHA]));
      });
    render(<ProjectsPage />);
    expect(await screen.findByText("Gamma App")).toBeInTheDocument();
    expect(screen.getByText("All projects · last runs")).toBeInTheDocument();
    expect(screen.getByText(/^3 projects/)).toBeInTheDocument();

    act(() => {
      urlStore.set("?search=alpha");
    });

    expect(screen.queryByText("All projects · last runs")).not.toBeInTheDocument();
    expect(screen.queryByText(/^3 projects/)).not.toBeInTheDocument();
    expect(screen.queryByText("Gamma App")).not.toBeInTheDocument();

    await waitFor(() => expect(fetchedSearches()).toEqual(["", "alpha"]));
    act(() => releaseAlpha());

    expect(await screen.findByText("Alpha App")).toBeInTheDocument();
    expect(screen.getByText(/^1 project ·/)).toBeInTheDocument();
    expect(screen.getByText("All projects · last runs")).toBeInTheDocument();
  });
});

describe("Projects page view preference", () => {
  // Only the table view prints this hint above its rows.
  const TABLE_VIEW_HINT = /click any column to sort/;

  function serverHtml(): string {
    // The server has no window: render the way Next.js SSR does.
    const realWindow = globalThis.window;
    vi.stubGlobal("window", undefined);
    try {
      return renderToString(<ProjectsPage />);
    } finally {
      vi.stubGlobal("window", realWindow);
    }
  }

  it("hydrates without a mismatch, then shows the stored table view with Table selected", async () => {
    const html = serverHtml();
    window.localStorage.setItem("vibeaudit:projects:view", "table");
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    const errors: string[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.map(String).join(" "));
    });

    let root: Root | undefined;

    try {
      await act(async () => {
        root = hydrateRoot(container, <ProjectsPage />, {
          onRecoverableError: (error) => errors.push(String(error)),
        });
      });
      await waitFor(() =>
        expect(within(container).getByText("Alpha App")).toBeInTheDocument()
      );

      expect(errors.filter((message) => /hydrat|match/i.test(message))).toEqual([]);
      expect(within(container).getByText(TABLE_VIEW_HINT)).toBeInTheDocument();
      expect(within(container).getByRole("button", { name: "Table" })).toHaveAttribute(
        "data-variant",
        "default"
      );
      expect(within(container).getByRole("button", { name: "Cards" })).toHaveAttribute(
        "data-variant",
        "outline"
      );
    } finally {
      consoleError.mockRestore();
      act(() => root?.unmount());
      container.remove();
    }
  });

  it("keeps the picked view after a remount", async () => {
    const first = render(<ProjectsPage />);
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(screen.getByText(TABLE_VIEW_HINT)).toBeInTheDocument();
    first.unmount();

    render(<ProjectsPage />);
    expect(await screen.findByText("Alpha App")).toBeInTheDocument();
    expect(screen.getByText(TABLE_VIEW_HINT)).toBeInTheDocument();
  });
});
