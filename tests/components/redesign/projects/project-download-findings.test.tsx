import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The project header has a "Download all findings" button once the project has
// a completed audit. It opens a dialog that downloads the export of the latest
// completed run (the same zip as "Download All" on the run page). The dialog
// itself is covered in download-findings-button.test.tsx.

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

const routerMock = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
const setContextMock = vi.fn();
const activeRunsValue = { runs: [], byProjectId: new Map(), isLoading: false };
const runIdToSlug: Record<string, string> = {
  "run-1": "run-1-slug",
  "run-2": "run-2-slug",
};

const { triggerEndpointDownloadMock } = vi.hoisted(() => ({
  triggerEndpointDownloadMock: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock("@/lib/audit-export", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit-export")>();
  return { ...original, triggerEndpointDownload: triggerEndpointDownloadMock };
});

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: PROJECT_ID,
    projectSlug: PROJECT_SLUG,
    resolveRunId: () => undefined,
    resolveRunSlug: (runId: string | undefined) =>
      runId ? runIdToSlug[runId] : undefined,
  }),
}));

vi.mock("@/components/active-runs/active-runs-context", () => ({
  useActiveRuns: () => activeRunsValue,
}));

vi.mock("@/components/redesign/chrome/sidebar-context", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/components/redesign/chrome/sidebar-context")>();
  return { ...original, useSidebar: () => ({ setContext: setContextMock }) };
});

import ProjectDashboardPage from "@/app/(dashboard)/projects/[projectSlug]/page";

const RUN_DATE = "2026-11-20T10:00:00.000Z";
const NEWER_RUN_DATE = "2026-11-25T10:00:00.000Z";

const severityCounts = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 };

function run(id: string, status: string, date: string) {
  return {
    id,
    slug: runIdToSlug[id],
    status,
    engine: "claude_cli",
    engineModel: null,
    overallGrade: status === "COMPLETED" ? "B" : null,
    createdAt: date,
    completedAt: status === "COMPLETED" ? date : null,
  };
}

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
        severityCounts,
      },
    ],
    liveGrade: { grade: "B", score: 82, cleanupEffort: "M", allClear: false },
    overallCleanupEffort: "M",
    latestCompletedRunId: "run-1",
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    auditRuns: [run("run-1", "COMPLETED", RUN_DATE)],
    ...overrides,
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

function serveProject(detail: Record<string, unknown>) {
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
    if (url.endsWith("/export/severity-counts")) {
      return jsonResponse({ counts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 } });
    }
    if (url.startsWith("/api/runs/")) return jsonResponse({ status: "RUNNING" });
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  triggerEndpointDownloadMock.mockReset();
  triggerEndpointDownloadMock.mockResolvedValue(undefined);
  vi.stubGlobal("fetch", fetchMock);
  installLocalStorageStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

async function renderLoaded(detail: Record<string, unknown>) {
  serveProject(detail);
  render(<ProjectDashboardPage />);
  await screen.findByRole("heading", { level: 1, name: "Alpha App" });
}

function downloadButton(): HTMLElement | null {
  return screen.queryByRole("button", { name: "Download all findings" });
}

// Opens the dialog, waits for the counts and downloads with the default
// selection (every available severity).
async function downloadEverything() {
  fireEvent.click(downloadButton()!);
  await screen.findByRole("checkbox", { name: "High (1 finding)" });
  fireEvent.click(screen.getByRole("button", { name: /^download$/i }));
}

describe("Download findings on the project page", () => {
  it("downloads the export of the latest completed run", async () => {
    await renderLoaded(projectDetail());

    expect(downloadButton()).not.toBeNull();
    await downloadEverything();

    expect(triggerEndpointDownloadMock).toHaveBeenCalledTimes(1);
    expect(triggerEndpointDownloadMock).toHaveBeenCalledWith("/api/runs/run-1/export");
  });

  it("while a newer run is in flight, still downloads the latest completed run", async () => {
    await renderLoaded(
      projectDetail({
        latestCompletedRunId: "run-1",
        auditRuns: [run("run-2", "RUNNING", NEWER_RUN_DATE), run("run-1", "COMPLETED", RUN_DATE)],
      })
    );

    await downloadEverything();

    expect(triggerEndpointDownloadMock).toHaveBeenCalledWith("/api/runs/run-1/export");
  });

  // The page polls while a run is in flight. When that run completes, the
  // button points at the new run: an open dialog must not keep the counts and
  // the selection of the old run.
  it("resets the open dialog when the latest completed run changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderLoaded(
        projectDetail({
          latestCompletedRunId: "run-1",
          auditRuns: [run("run-2", "RUNNING", NEWER_RUN_DATE), run("run-1", "COMPLETED", RUN_DATE)],
        })
      );
      fireEvent.click(downloadButton()!);
      await screen.findByRole("checkbox", { name: "High (1 finding)" });
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      serveProject(
        projectDetail({
          latestCompletedRunId: "run-2",
          auditRuns: [run("run-2", "COMPLETED", NEWER_RUN_DATE), run("run-1", "COMPLETED", RUN_DATE)],
        })
      );
      await vi.advanceTimersByTimeAsync(5_000);
      // The poll ran: the page fetched the project a second time.
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === `/api/projects/${PROJECT_ID}`)
      ).toHaveLength(2);

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("project without a completed audit: no Download findings button", async () => {
    await renderLoaded(
      projectDetail({
        latestScores: [],
        liveGrade: null,
        overallCleanupEffort: null,
        latestCompletedRunId: null,
        auditRuns: [],
      })
    );

    expect(downloadButton()).toBeNull();
  });
});
