import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A single-domain re-audit runs on the completed run, so the run stays
// COMPLETED and the old result stays live until the new one lands. The project
// page shows the re-audit as a badge on that domain's row, keeps the old
// numbers, and polls until the re-audit ends.

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

const routerMock = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
const setContextMock = vi.fn();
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

const zeroCritical = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 };

function completedRun(id: string, date: string) {
  return {
    id,
    slug: runIdToSlug[id],
    status: "COMPLETED",
    engine: "claude_cli",
    engineModel: null,
    overallGrade: "B",
    createdAt: date,
    completedAt: date,
  };
}

// Same shape as the `projectDetail` fixture in tests/e2e/redesign/csp-nonce.spec.ts.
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
        severityCounts: zeroCritical,
      },
      {
        domain: "PERFORMANCE",
        score: 78,
        grade: "B",
        cleanupEffort: "M",
        findingsCount: 1,
        severityCounts: zeroCritical,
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
    auditRuns: [completedRun("run-1", RUN_DATE)],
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
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  installLocalStorageStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

async function renderLoaded(detail: Record<string, unknown>) {
  serveProject(detail);
  const view = render(<ProjectDashboardPage />);
  await screen.findByRole("heading", { level: 1, name: "Alpha App" });
  return view;
}

function domainRow(domain: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`tr[data-domain="${domain}"]`);
  if (!row) throw new Error(`No row for ${domain}`);
  return row;
}

function projectFetches(): number {
  return fetchMock.mock.calls.filter(([input]) => String(input) === `/api/projects/${PROJECT_ID}`)
    .length;
}

describe("project page during a single-domain re-audit", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("badges the domain under re-audit and keeps its numbers", async () => {
    await renderLoaded(projectDetail({ reauditingDomain: "SECURITY" }));

    const security = domainRow("SECURITY");
    expect(within(security).getByText("Re-auditing…")).toBeInTheDocument();
    expect(within(security).queryByText("No findings")).toBeNull();
    expect(within(domainRow("PERFORMANCE")).queryByText("Re-auditing…")).toBeNull();
  });

  it("polls while a domain re-audits and drops the badge when it ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await renderLoaded(projectDetail({ reauditingDomain: "SECURITY" }));
    expect(projectFetches()).toBe(1);

    serveProject(projectDetail({ reauditingDomain: null }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(projectFetches()).toBe(2);
    expect(within(domainRow("SECURITY")).queryByText("Re-auditing…")).toBeNull();
  });

  it("does not poll when no domain re-audits", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await renderLoaded(projectDetail({ reauditingDomain: null }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(projectFetches()).toBe(1);
  });
});
