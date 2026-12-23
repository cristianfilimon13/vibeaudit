import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The project page names the latest completed run by its stored run number,
// the same number the run page hero shows. A failed run still takes a number,
// so the position among completed runs is not the run number.

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

const routerMock = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
const activeRunsValue = { runs: [], byProjectId: new Map(), isLoading: false };
const runIdToSlug: Record<string, string> = {
  "run-1": "run-1-slug",
  "run-2": "run-2-slug",
};

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: PROJECT_ID,
    projectSlug: PROJECT_SLUG,
    resolveRunId: () => undefined,
    resolveRunSlug: (runId: string | undefined) => (runId ? runIdToSlug[runId] : undefined),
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

const FAILED_RUN_DATE = "2026-11-20T10:00:00.000Z";
const RUN_DATE = "2026-11-25T10:00:00.000Z";

function run(id: string, runNumber: number, status: string, date: string) {
  return {
    id,
    slug: runIdToSlug[id],
    runNumber,
    status,
    engine: "claude_cli",
    engineModel: null,
    overallGrade: status === "COMPLETED" ? "B" : null,
    overallGradeRefined: null,
    createdAt: date,
    completedAt: status === "COMPLETED" ? date : null,
  };
}

// The first run failed, so the only completed run is run #2.
function projectDetail(overrides: Record<string, unknown> = {}) {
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
        severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
      },
    ],
    liveGrade: { grade: "B", score: 82, cleanupEffort: "M", allClear: false },
    overallCleanupEffort: "M",
    latestCompletedRunId: "run-2",
    comparativeBaselineRunId: "run-2",
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    auditRuns: [
      run("run-2", 2, "COMPLETED", RUN_DATE),
      run("run-1", 1, "FAILED", FAILED_RUN_DATE),
    ],
    ...overrides,
  };
}

let detail = projectDetail();

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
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
  detail = projectDetail();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/projects/${PROJECT_ID}`) return jsonResponse(detail);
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
  window.localStorage.clear();
});

describe("project page run number", () => {
  it("names the latest completed run by its stored number after a failed first run", async () => {
    render(<ProjectDashboardPage />);
    await screen.findByRole("heading", { level: 1, name: "Alpha App" });

    const findings = screen
      .getByRole("heading", { name: "Last run · all findings" })
      .closest("section") as HTMLElement;
    expect(within(findings).getByText(/^run #2/)).toBeInTheDocument();
    expect(within(findings).queryByText(/^run #1/)).toBeNull();
    expect(within(findings).getByRole("link", { name: /view all findings/i })).toHaveTextContent(
      "Run #2"
    );
    expect(screen.getByText("Track changes since run #2")).toBeInTheDocument();
  });

  // The server links the latest run on the project's branch, so the toggle
  // names that run, not the latest one.
  it("names the run that a comparative run links", async () => {
    detail = projectDetail({
      latestCompletedRunId: "run-2",
      comparativeBaselineRunId: "run-1",
      auditRuns: [
        run("run-2", 2, "COMPLETED", RUN_DATE),
        run("run-1", 1, "COMPLETED", FAILED_RUN_DATE),
      ],
    });
    render(<ProjectDashboardPage />);

    expect(await screen.findByText("Track changes since run #1")).toBeInTheDocument();
  });

  it("turns the toggle off when the project's branch has no completed run", async () => {
    detail = projectDetail({ branch: "feature/x", comparativeBaselineRunId: null });
    render(<ProjectDashboardPage />);

    expect(
      await screen.findByText("· needs a completed run on feature/x first")
    ).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Track changes" })).toBeDisabled();
  });
});
