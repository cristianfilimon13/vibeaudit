import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The project page groups what configures the next run in one "Next run"
// strip: the track-changes toggle and Run audit sit there, the project
// navigation does not. The run is comparative only when the toggle is on.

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
    comparativeBaselineRunId: "run-1",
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
    if (url === `/api/projects/${PROJECT_ID}/runs`) {
      return jsonResponse({ id: "run-2", slug: "run-2-slug" }, 201);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  installLocalStorageStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function runPostBody(): Record<string, unknown> {
  const call = fetchMock.mock.calls.find(
    ([input, init]) =>
      String(input) === `/api/projects/${PROJECT_ID}/runs` && init?.method === "POST"
  );
  expect(call).toBeDefined();
  return JSON.parse(String(call![1].body));
}

async function renderPage() {
  render(<ProjectDashboardPage />);
  await screen.findByRole("heading", { level: 1, name: "Alpha App" });
  return screen.getByRole("group", { name: "Next run" });
}

describe("project page next-run strip", () => {
  it("holds the toggle and Run audit, and keeps the project navigation out", async () => {
    const group = await renderPage();

    expect(within(group).getByRole("switch", { name: "Track changes since run #1" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Run audit" })).toBeInTheDocument();

    const nav = screen.getByRole("navigation", { name: "Project" });
    expect(group.contains(nav)).toBe(false);
    expect(within(group).queryByRole("link", { name: /Compare audits/ })).not.toBeInTheDocument();
  });

  it("starts a standalone run while the toggle is off", async () => {
    const group = await renderPage();
    const run = within(group).getByRole("button", { name: "Run audit" });
    await waitFor(() => expect(within(group).getByTestId("run-estimate")).toBeInTheDocument());

    fireEvent.click(run);

    await waitFor(() => expect(routerMock.push).toHaveBeenCalled());
    expect(runPostBody()).not.toHaveProperty("comparative");
  });

  it("starts a comparative run when the toggle is on", async () => {
    const group = await renderPage();
    await waitFor(() => expect(within(group).getByTestId("run-estimate")).toBeInTheDocument());

    fireEvent.click(within(group).getByRole("switch", { name: "Track changes since run #1" }));
    fireEvent.click(within(group).getByRole("button", { name: "Run audit" }));

    await waitFor(() => expect(routerMock.push).toHaveBeenCalled());
    expect(runPostBody()).toMatchObject({ comparative: true });
  });
});
