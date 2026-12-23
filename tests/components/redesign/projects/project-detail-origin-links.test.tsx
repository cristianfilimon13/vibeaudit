import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The project page shows the latest run. Its links into that run's pages carry
// `?from=project`, so the domain and "All findings" pages show one link back to
// the project instead of a trail through the run (a different report).

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

const routerMock = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
const activeRunsValue = { runs: [], byProjectId: new Map(), isLoading: false };

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: PROJECT_ID,
    projectSlug: PROJECT_SLUG,
    resolveRunId: () => undefined,
    resolveRunSlug: (runId: string | undefined) =>
      runId === "run-1" ? "run-1-slug" : undefined,
  }),
}));

vi.mock("@/components/active-runs/active-runs-context", () => ({
  useActiveRuns: () => activeRunsValue,
}));

vi.mock("@/components/redesign/chrome/sidebar-context", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/components/redesign/chrome/sidebar-context")>();
  return { ...original, useSidebar: () => ({ setContext: vi.fn() }) };
});

import ProjectDashboardPage from "@/app/(dashboard)/projects/[projectSlug]/page";

const RUN_DATE = "2026-11-20T10:00:00.000Z";
const severityCounts = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 };

function projectDetail() {
  return {
    id: PROJECT_ID,
    name: "Alpha App",
    repoPath: "https://github.com/acme/alpha-app",
    repoType: "github_app",
    installationId: "123",
    githubRepoId: "456",
    disconnectedAt: null,
    useByok: false,
    branch: "main",
    githubAppSlug: "example-app",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    promptGenerationError: null,
    graphIndexError: null,
    repoCloneError: null,
    latestScores: [
      {
        domain: "SECURITY",
        score: 82,
        grade: "B",
        cleanupEffort: "M",
        findingsCount: 1,
        severityCounts,
      },
    ],
    liveGrade: { grade: "B", score: 80, cleanupEffort: "M", allClear: false },
    overallCleanupEffort: "M",
    latestCompletedRunId: "run-1",
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    auditRuns: [
      {
        id: "run-1",
        slug: "run-1-slug",
        status: "COMPLETED",
        engine: "claude_cli",
        engineModel: null,
        overallGrade: "B",
        createdAt: RUN_DATE,
        completedAt: RUN_DATE,
      },
    ],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Node 22+ leaks an incomplete globalThis.localStorage into window in jsdom.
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
  Object.defineProperty(window, "localStorage", { configurable: true, value: stub });
}

const fetchMock = vi.fn();

beforeEach(() => {
  routerMock.push.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/projects/${PROJECT_ID}`) return jsonResponse(projectDetail());
    if (url.startsWith(`/api/projects/${PROJECT_ID}/runs/estimate`)) {
      return jsonResponse({
        isFirstRun: false,
        estimatedTokens: 25_000,
        usdLow: 1,
        usdHigh: 2,
        usdEstimate: 1.5,
        basis: "history",
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  installLocalStorageStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("project page links into the latest run", () => {
  // A11y M-07: a domain row is a link in the domain cell, not a clickable
  // `<tr>`, so a screen reader finds a control and the link opens in a new tab.
  it("opens a domain with the project origin", async () => {
    render(<ProjectDashboardPage />);
    await screen.findByRole("heading", { level: 1, name: "Alpha App" });

    const securityRow = screen
      .getAllByRole("row")
      .find((row) => within(row).queryByText("Security"));
    const link = within(securityRow!).getByRole("link", { name: "Security" });

    expect(link).toHaveAttribute(
      "href",
      `/projects/${PROJECT_SLUG}/runs/run-1-slug/domains/security?from=project`
    );
    expect(securityRow).not.toHaveAttribute("tabindex");
    // The row no longer navigates through the router on its own.
    fireEvent.click(securityRow!);
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it("opens All findings with the project origin", async () => {
    render(<ProjectDashboardPage />);
    await screen.findByRole("heading", { level: 1, name: "Alpha App" });

    expect(screen.getByRole("link", { name: /View all/ })).toHaveAttribute(
      "href",
      `/projects/${PROJECT_SLUG}/runs/run-1-slug/findings?from=project`
    );
  });
});

describe("project page domain rows", () => {
  it("shows plain text rows when no completed run exists to open", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `/api/projects/${PROJECT_ID}`) {
        return jsonResponse({ ...projectDetail(), latestCompletedRunId: null });
      }
      if (url.startsWith(`/api/projects/${PROJECT_ID}/runs/estimate`)) {
        return jsonResponse({
          isFirstRun: false,
          estimatedTokens: 25_000,
          usdLow: 1,
          usdHigh: 2,
          usdEstimate: 1.5,
          basis: "history",
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<ProjectDashboardPage />);
    await screen.findByRole("heading", { level: 1, name: "Alpha App" });

    const securityRow = screen
      .getAllByRole("row")
      .find((row) => within(row).queryByText("Security"));
    expect(securityRow).toBeDefined();
    expect(within(securityRow!).queryByRole("link")).toBeNull();
    expect(within(securityRow!).queryByRole("button")).toBeNull();
  });
});

// A11y M-03: the page skeleton was a bare `animate-pulse` block, so a screen
// reader user heard nothing while the project loaded.
describe("project page while it loads", () => {
  it("announces the loading skeleton and drops it once the project is in", async () => {
    render(<ProjectDashboardPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading project");

    await screen.findByRole("heading", { level: 1, name: "Alpha App" });
    expect(screen.queryByText("Loading project")).toBeNull();
  });
});
