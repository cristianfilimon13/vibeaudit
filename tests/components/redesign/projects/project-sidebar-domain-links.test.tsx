import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SidebarContext } from "@/lib/redesign/sidebar-types";

// The project page fills the sidebar with its domains. Each domain links to
// the same page as its row in the Domains table: the domain in the latest
// completed run.

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

const routerMock = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
const setContextMock = vi.fn();
const activeRunsValue = { runs: [], byProjectId: new Map(), isLoading: false };
const runIdToSlug: Record<string, string> = { "run-1": "run-1-slug" };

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
const counts = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 };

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
        score: 40,
        grade: "D",
        cleanupEffort: "L",
        findingsCount: 1,
        severityCounts: counts,
      },
      {
        domain: "CODE_QUALITY",
        score: 78,
        grade: "B",
        cleanupEffort: "M",
        findingsCount: 1,
        severityCounts: counts,
      },
    ],
    liveGrade: { grade: "C", score: 60, cleanupEffort: "M", allClear: false },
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
        overallGrade: "C",
        createdAt: RUN_DATE,
        completedAt: RUN_DATE,
      },
    ],
    ...overrides,
  };
}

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

function lastDomainsContext(): Extract<SidebarContext, { kind: "domains" }> | undefined {
  const calls = setContextMock.mock.calls.map(([ctx]) => ctx as SidebarContext);
  return calls.filter((ctx) => ctx.kind === "domains").at(-1) as
    | Extract<SidebarContext, { kind: "domains" }>
    | undefined;
}

beforeEach(() => {
  fetchMock.mockReset();
  setContextMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  installLocalStorageStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("project page sidebar domains", () => {
  it("links each sidebar domain to that domain in the latest completed run", async () => {
    serveProject(projectDetail());
    render(<ProjectDashboardPage />);
    await screen.findByRole("heading", { level: 1, name: "Alpha App" });

    await waitFor(() => expect(lastDomainsContext()?.items?.length).toBe(2));
    const hrefs = Object.fromEntries(
      (lastDomainsContext()?.items ?? []).map((item) => [item.id, item.href])
    );
    expect(hrefs).toEqual({
      SECURITY: `/projects/${PROJECT_SLUG}/runs/run-1-slug/domains/security?from=project`,
      CODE_QUALITY: `/projects/${PROJECT_SLUG}/runs/run-1-slug/domains/code_quality?from=project`,
    });
  });

  it("leaves the sidebar domains without a link when no run has completed", async () => {
    serveProject(projectDetail({ latestCompletedRunId: null }));
    render(<ProjectDashboardPage />);
    await screen.findByRole("heading", { level: 1, name: "Alpha App" });

    await waitFor(() => expect(lastDomainsContext()?.items?.length).toBe(2));
    for (const item of lastDomainsContext()?.items ?? []) {
      expect(item.href).toBeUndefined();
    }
  });
});
