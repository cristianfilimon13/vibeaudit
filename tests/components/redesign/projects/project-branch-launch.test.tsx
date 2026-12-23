import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The branch of the next run. The project page sends it with the launch and with
// its estimate, only when it is not the main branch. A run on another branch
// changes no number of the project: with no completed run on the main branch, the
// page shows no grade and says why.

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
    resolveRunSlug: (runId: string | undefined) => (runId ? `${runId}-slug` : undefined),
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

const severityCounts = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 };

function completedRun(
  runNumber: number,
  { branch = "main", offMain = false }: { branch?: string; offMain?: boolean } = {}
) {
  const date = `2026-11-${10 + runNumber}T10:00:00.000Z`;
  return {
    id: `run-${runNumber}`,
    slug: `run-${runNumber}-slug`,
    runNumber,
    status: "COMPLETED",
    engine: "claude_cli",
    engineModel: null,
    engineLabel: "Claude CLI",
    branch,
    headSha: `${runNumber}abcdef0123456789`,
    offMain,
    overallGrade: "B",
    trendScore: offMain ? null : 80,
    overallCleanupEffort: "M",
    createdAt: date,
    completedAt: date,
  };
}

const MAIN_RUN = completedRun(1);
const FEATURE_RUN = completedRun(2, { branch: "fix/auth", offMain: true });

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
    hasBranches: true,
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
    branchBaselines: [{ branch: "fix/auth", runId: "run-2" }],
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    // The API lists the newest run first.
    auditRuns: [FEATURE_RUN, MAIN_RUN],
    ...overrides,
  };
}

const ONLY_FEATURE_RUN = {
  latestScores: [],
  liveGrade: null,
  overallCleanupEffort: null,
  latestCompletedRunId: null,
  comparativeBaselineRunId: null,
  auditRuns: [FEATURE_RUN],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const fetchMock = vi.fn();

function serve(detail: ReturnType<typeof projectDetail>) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `/api/projects/${PROJECT_ID}`) return jsonResponse(detail);
    if (url === `/api/projects/${PROJECT_ID}/branches`) {
      return jsonResponse({
        branches: ["main", "fix/auth", "fix/ui"],
        mainBranch: "main",
        currentBranch: null,
      });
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
    if (url === `/api/projects/${PROJECT_ID}/runs` && init?.method === "POST") {
      return jsonResponse({ id: "run-3", slug: "run-3-slug" }, 201);
    }
    if (url.endsWith("/export/severity-counts")) return jsonResponse({ counts: severityCounts });
    throw new Error(`Unexpected fetch: ${url}`);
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

beforeEach(() => {
  routerMock.push.mockReset();
  routerMock.replace.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView = vi.fn();
  installLocalStorageStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function renderPage(overrides: Record<string, unknown> = {}) {
  serve(projectDetail(overrides));
  render(<ProjectDashboardPage />);
  await screen.findByRole("heading", { level: 1, name: "Alpha App" });
  const strip = within(screen.getByRole("group", { name: "Next run" }));
  await strip.findByTestId("run-estimate");
  return strip;
}

const picker = () => screen.queryByRole("button", { name: /^Branch of the next run:/ });

async function pick(branch: string) {
  fireEvent.click(picker()!);
  fireEvent.click(await screen.findByRole("option", { name: branch }));
}

const requests = (path: string) =>
  fetchMock.mock.calls.filter(([input]) => String(input).startsWith(path));

async function launch(strip: ReturnType<typeof within>): Promise<Record<string, unknown>> {
  fireEvent.click(strip.getByRole("button", { name: "Run audit" }));
  await waitFor(() => expect(routerMock.push).toHaveBeenCalled());
  const post = requests(`/api/projects/${PROJECT_ID}/runs`).find(
    ([, init]) => init?.method === "POST"
  );
  return JSON.parse(String(post![1].body));
}

const launchEstimates = () =>
  requests(`/api/projects/${PROJECT_ID}/runs/estimate`).map(([input]) => String(input));

describe("the branch of the next run", () => {
  it("is the main branch by default, and the launch sends none", async () => {
    const strip = await renderPage();

    expect(picker()).toHaveAccessibleName("Branch of the next run: main");
    expect(await launch(strip)).not.toHaveProperty("branch");
    expect(requests(`/api/projects/${PROJECT_ID}/branches`)).toEqual([]);
    expect(launchEstimates().filter((url) => url.includes("branch="))).toEqual([]);
  });

  it("goes with the launch and with the estimate that gates it", async () => {
    const strip = await renderPage();
    await pick("fix/auth");
    await waitFor(() => expect(launchEstimates().at(-1)).toContain("branch=fix%2Fauth"));
    const before = launchEstimates().length;

    expect(await launch(strip)).toMatchObject({ branch: "fix/auth" });

    expect(
      launchEstimates()
        .slice(before)
        .every((url) => url.includes("branch=fix%2Fauth"))
    ).toBe(true);
    expect(launchEstimates().length).toBeGreaterThan(before);
  });

  it("back on the main branch sends none again", async () => {
    const strip = await renderPage();
    await pick("fix/auth");
    await pick("main main branch");

    expect(await launch(strip)).not.toHaveProperty("branch");
  });

  it("names the baseline of the branch, or the branch that has none", async () => {
    const strip = await renderPage();
    expect(strip.getByRole("switch", { name: "Track changes since run #1" })).toBeEnabled();

    await pick("fix/auth");
    expect(strip.getByRole("switch", { name: "Track changes since run #2" })).toBeEnabled();

    await pick("fix/ui");
    expect(strip.getByRole("switch", { name: "Track changes" })).toBeDisabled();
    expect(strip.getByText("· needs a completed run on fix/ui first")).toBeInTheDocument();
  });

  it("tracks no changes on a branch that has no baseline", async () => {
    const strip = await renderPage();
    fireEvent.click(strip.getByRole("switch", { name: "Track changes since run #1" }));
    await pick("fix/ui");

    const body = await launch(strip);

    expect(body).toMatchObject({ branch: "fix/ui" });
    expect(body).not.toHaveProperty("comparative");
  });

  it("has no picker for a plain folder", async () => {
    const strip = await renderPage({
      repoType: "filesystem",
      repoPath: "/srv/code/app",
      hasBranches: false,
      branchBaselines: [],
    });

    expect(picker()).not.toBeInTheDocument();
    expect(await launch(strip)).not.toHaveProperty("branch");
  });
});

describe("a run on another branch", () => {
  it("shows its code in the run list, with the note, and leaves the headline", async () => {
    await renderPage();

    const feature = screen.getByRole("link", { name: /^#2/ });
    expect(feature).toHaveTextContent("fix/auth@2abcdef");
    expect(feature).toHaveTextContent("not on main");
    const main = screen.getByRole("link", { name: /^#1/ });
    expect(main).toHaveTextContent("main@1abcdef");
    expect(main).not.toHaveTextContent("not on main");

    // The headline line and the hint of "Last run".
    expect(screen.getAllByText(/^run #1 ·/)).toHaveLength(2);
    expect(screen.queryByText(/^run #2 ·/)).not.toBeInTheDocument();
    expect(screen.getByText("80 / 100")).toBeInTheDocument();
  });

  it("is not a point of the score evolution", async () => {
    await renderPage();

    const card = screen
      .getByRole("heading", { level: 2, name: "Score evolution" })
      .closest("section")!;
    expect(card).toHaveTextContent("One run so far. The score evolution starts with the second run.");
    expect(card).toHaveTextContent(/1 runs/);
  });

  it("alone gives the project no grade, and the page says why", async () => {
    await renderPage(ONLY_FEATURE_RUN);

    expect(screen.getByText("No grade yet.").closest("p")).toHaveTextContent(
      "No grade yet. Only runs on main count in the project grade, and none is complete."
    );
    expect(screen.queryByText(/\/ 100/)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Last run · all findings" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Code quality matrix" })).toBeNull();
    expect(screen.getByText("No completed audit on main")).toBeInTheDocument();
    expect(screen.getByText("No runs on main yet")).toBeInTheDocument();
    // The run itself stays one click away.
    expect(screen.getByRole("link", { name: /^#2/ })).toHaveAttribute(
      "href",
      `/projects/${PROJECT_SLUG}/runs/run-2-slug`
    );
    expect(routerMock.replace).not.toHaveBeenCalled();
  });

  // The owner moves the main branch to a branch that already has runs. Those runs
  // were launched off the main branch and keep that flag, so they still do not
  // count. The page must not claim that the branch has no completed run.
  it("explains why the runs on a branch from before it became the main branch do not count", async () => {
    await renderPage({ ...ONLY_FEATURE_RUN, branch: "fix/auth" });

    expect(screen.getByText("No grade yet.").closest("p")).toHaveTextContent(
      "No grade yet. Runs started before fix/auth became the main branch do not count in the project grade. None started since is complete."
    );
    expect(
      screen.getByText("No completed audit since fix/auth became the main branch")
    ).toBeInTheDocument();
    expect(screen.getByText("No runs since fix/auth became the main branch")).toBeInTheDocument();
    expect(screen.queryByText(/No completed audit on fix\/auth/)).toBeNull();
    expect(screen.queryByText(/No runs on fix\/auth yet/)).toBeNull();
  });

  it("alone is no baseline for the main branch", async () => {
    const strip = await renderPage(ONLY_FEATURE_RUN);

    expect(strip.getByRole("switch", { name: "Track changes" })).toBeDisabled();
    expect(strip.getByText("· needs a completed run on main first")).toBeInTheDocument();
  });
});
