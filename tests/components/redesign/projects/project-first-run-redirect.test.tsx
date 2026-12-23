import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// [Bug] Project page hides the first running audit. A project whose only run
// is still in flight has nothing to show on its dashboard: "Score 0 / 100",
// "run #0 · 0 findings", an empty domain table. That reads as a stuck audit.
// While no run is COMPLETED, opening the project replaces the URL with the
// in-flight run's page instead.

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

const routerMock = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
const setContextMock = vi.fn();
const activeRunsValue = { runs: [], byProjectId: new Map(), isLoading: false };
// The [projectSlug] layout's run slug→id map. The run page 404s on a slug
// that is not in it.
let layoutRunSlugToId: Record<string, string> = {};

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: PROJECT_ID,
    projectSlug: PROJECT_SLUG,
    resolveRunId: (runSlug: string | undefined) =>
      runSlug ? layoutRunSlugToId[runSlug] : undefined,
    resolveRunSlug: () => undefined,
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

function run(slug: string, status: string, createdAt: string) {
  return {
    id: `id-${slug}`,
    slug,
    status,
    engine: "claude_cli",
    engineModel: null,
    overallGrade: status === "COMPLETED" ? "B" : null,
    createdAt,
    completedAt: status === "COMPLETED" ? createdAt : null,
  };
}

function projectDetail(auditRuns: ReturnType<typeof run>[]) {
  const completed = auditRuns.find((r) => r.status === "COMPLETED") ?? null;
  return {
    id: PROJECT_ID,
    name: "Alpha App",
    repoPath: "/repos/alpha-app",
    repoType: "filesystem",
    installationId: null,
    githubRepoId: null,
    disconnectedAt: null,
    useByok: false,
    branch: "main",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    promptGenerationError: null,
    graphIndexError: null,
    repoCloneError: null,
    latestScores: [],
    liveGrade: null,
    overallCleanupEffort: null,
    latestCompletedRunId: completed?.id ?? null,
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    auditRuns,
  };
}

const fetchMock = vi.fn();

function serveProject(detail: ReturnType<typeof projectDetail>) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/projects/${PROJECT_ID}`) {
      return new Response(JSON.stringify(detail), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.startsWith(`/api/projects/${PROJECT_ID}/runs/estimate`)) {
      return new Response(
        JSON.stringify({ isFirstRun: false, estimatedTokens: 25_000, usdLow: 1, usdHigh: 2 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

beforeEach(() => {
  routerMock.push.mockReset();
  routerMock.replace.mockReset();
  routerMock.refresh.mockReset();
  layoutRunSlugToId = { "2026-11-25": "id-2026-11-25", "2026-11-20": "id-2026-11-20" };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOW = "2026-11-25T01:00:00.000Z";
const EARLIER = "2026-11-20T10:00:00.000Z";

describe("project page with no completed audit", () => {
  it.each(["RUNNING", "PREPARING_CLONE", "PREPARING_PROMPTS", "AWAITING_CHECKLIST_APPROVAL"])(
    "replaces the URL with the in-flight run's page when the only run is %s",
    async (status) => {
      serveProject(projectDetail([run("2026-11-25", status, NOW)]));

      render(<ProjectDashboardPage />);

      await waitFor(() =>
        expect(routerMock.replace).toHaveBeenCalledWith(
          `/projects/${PROJECT_SLUG}/runs/2026-11-25`,
        ),
      );
      expect(routerMock.push).not.toHaveBeenCalled();
      // No flash of the empty dashboard while the redirect lands.
      expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
      expect(document.body.textContent ?? "").not.toMatch(/run #0/);
    },
  );

  it("refreshes the layout before it redirects to a run the layout does not know yet", async () => {
    // The run started after the layout loaded its run map (another tab, or
    // the active-runs poll picked it up while the empty hero was open).
    layoutRunSlugToId = {};
    serveProject(projectDetail([run("2026-11-25", "RUNNING", NOW)]));

    const view = render(<ProjectDashboardPage />);

    await waitFor(() => expect(routerMock.refresh).toHaveBeenCalledTimes(1));
    // A replace now would 404 on the run page, and it would also discard the
    // pending refresh.
    expect(routerMock.replace).not.toHaveBeenCalled();

    // The refreshed layout now maps the new run.
    layoutRunSlugToId = { "2026-11-25": "id-2026-11-25" };
    view.rerender(<ProjectDashboardPage />);

    await waitFor(() =>
      expect(routerMock.replace).toHaveBeenCalledWith(`/projects/${PROJECT_SLUG}/runs/2026-11-25`),
    );
    expect(routerMock.refresh).toHaveBeenCalledTimes(1);
  });

  it("stays on the dashboard when the only run FAILED", async () => {
    serveProject(projectDetail([run("2026-11-25", "FAILED", NOW)]));

    render(<ProjectDashboardPage />);

    await screen.findByRole("heading", { level: 1, name: "Alpha App" });
    expect(routerMock.replace).not.toHaveBeenCalled();
  });

  it("shows the first-run hero when the project has no run at all", async () => {
    serveProject(projectDetail([]));

    render(<ProjectDashboardPage />);

    await screen.findByRole("heading", { level: 1, name: "Alpha App" });
    expect(routerMock.replace).not.toHaveBeenCalled();
  });
});

describe("project page with a completed audit", () => {
  it("keeps the dashboard while a newer run is in flight", async () => {
    serveProject(
      projectDetail([
        run("2026-11-25", "RUNNING", NOW),
        run("2026-11-20", "COMPLETED", EARLIER),
      ]),
    );

    render(<ProjectDashboardPage />);

    await screen.findByRole("heading", { level: 1, name: "Alpha App" });
    expect(routerMock.replace).not.toHaveBeenCalled();
  });
});
