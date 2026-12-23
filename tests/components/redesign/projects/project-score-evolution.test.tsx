import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The "Score evolution" card plots every completed run at its `trendScore`: the
// API's live score of the run, the mean of its live domain scores, the same
// formula as the hero. The stored grade columns never set the point: the
// current runner leaves the legacy `overallGrade` null, and the worst grade
// converted to a score is not the mean. With exactly one run the card says the
// evolution starts with the second run, never "No runs yet".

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

// A run as the current runner leaves it: the refined grade only.
function completedRun(
  id: string,
  date: string,
  overallGradeRefined: string,
  extra: {
    runNumber?: number;
    overallGrade?: string | null;
    trendScore?: number | null;
    partial?: boolean;
    refinementRun?: { status: string } | null;
  } = {},
) {
  return {
    id,
    slug: `${id}-slug`,
    runNumber: extra.runNumber ?? null,
    status: "COMPLETED",
    engine: "claude_cli",
    engineModel: null,
    overallGrade: extra.overallGrade ?? null,
    overallGradeRefined,
    trendScore: extra.trendScore === undefined ? 70 : extra.trendScore,
    partial: extra.partial ?? false,
    overallCleanupEffort: "M",
    refinementRun: extra.refinementRun ?? null,
    createdAt: date,
    completedAt: date,
  };
}

function projectDetail(auditRuns: ReturnType<typeof completedRun>[]) {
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
        score: 62,
        grade: "D",
        cleanupEffort: "M",
        findingsCount: 1,
        severityCounts,
      },
    ],
    liveGrade: { grade: "D", score: 62, cleanupEffort: "M", allClear: false },
    overallCleanupEffort: "M",
    latestCompletedRunId: auditRuns[0].id,
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    auditRuns,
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

function serveProject(detail: ReturnType<typeof projectDetail>) {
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
      return jsonResponse({ counts: severityCounts });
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

function trendTitles(card: ReturnType<typeof within>) {
  return Array.from(card.getByTestId("score-trend").querySelectorAll("circle title")).map(
    (title) => title.textContent,
  );
}

async function scoreEvolutionCard(auditRuns: ReturnType<typeof completedRun>[]) {
  serveProject(projectDetail(auditRuns));
  render(<ProjectDashboardPage />);
  await screen.findByRole("heading", { level: 1, name: "Alpha App" });
  const title = screen.getByRole("heading", { level: 2, name: "Score evolution" });
  return within(title.closest("section")!);
}

describe("Score evolution on the project page", () => {
  it("with one run, says the evolution starts with the second run", async () => {
    const card = await scoreEvolutionCard([
      completedRun("run-1", "2026-11-25T10:00:00.000Z", "D"),
    ]);

    expect(
      card.getByText("One run so far. The score evolution starts with the second run."),
    ).toBeInTheDocument();
    expect(card.queryByText("No runs yet")).toBeNull();
  });

  it("plots runs that carry only the refined grade", async () => {
    const card = await scoreEvolutionCard([
      completedRun("run-2", "2026-11-25T10:00:00.000Z", "C"),
      completedRun("run-1", "2026-11-20T10:00:00.000Z", "D"),
    ]);

    const trend = card.getByTestId("score-trend");
    expect(trend.querySelectorAll("circle")).toHaveLength(2);
  });

  // Fifteen A domains and one D: the hero says 93. The worst grade (D) as a
  // score would say 65, a fake 30-point drop.
  it("plots the run's live mean domain score, like the hero", async () => {
    const titles = trendTitles(
      await scoreEvolutionCard([
        completedRun("run-2", "2026-11-25T10:00:00.000Z", "D", { runNumber: 2, trendScore: 93 }),
        completedRun("run-1", "2026-11-20T10:00:00.000Z", "A", { runNumber: 1, trendScore: 95 }),
      ]),
    );

    expect(titles).toEqual(["Run #1: 95 · Claude CLI", "Run #2: 93 · Claude CLI"]);
  });

  it("plots a run whose refinement failed and that has no stored raw grade", async () => {
    const titles = trendTitles(
      await scoreEvolutionCard([
        completedRun("run-2", "2026-11-25T10:00:00.000Z", "E", {
          runNumber: 2,
          trendScore: 81,
          refinementRun: { status: "FAILED" },
        }),
        completedRun("run-1", "2026-11-20T10:00:00.000Z", "D", { runNumber: 1, trendScore: 65 }),
      ]),
    );

    expect(titles).toEqual(["Run #1: 65 · Claude CLI", "Run #2: 81 · Claude CLI"]);
  });

  it("leaves a run without a trend score off the chart", async () => {
    const titles = trendTitles(
      await scoreEvolutionCard([
        completedRun("run-3", "2026-11-26T10:00:00.000Z", "C", { runNumber: 3, trendScore: null }),
        completedRun("run-2", "2026-11-25T10:00:00.000Z", "C", { runNumber: 2, trendScore: 75 }),
        completedRun("run-1", "2026-11-20T10:00:00.000Z", "D", { runNumber: 1, trendScore: 65 }),
      ]),
    );

    expect(titles).toEqual(["Run #1: 65 · Claude CLI", "Run #2: 75 · Claude CLI"]);
  });
});

// A run that left domains out has no score. The chart says so with a gap: a point
// at 0 or at the grade of the audited domains would be a drop that never happened.
describe("a partial run in the score evolution", () => {
  const partial = (id: string, date: string, runNumber: number) =>
    completedRun(id, date, "A", { runNumber, trendScore: null, partial: true });
  const complete = (id: string, date: string, runNumber: number, trendScore: number) =>
    completedRun(id, date, "D", { runNumber, trendScore });

  function tableRows(card: ReturnType<typeof within>) {
    return within(card.getByRole("table", { name: "Score trend by run" }))
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
  }

  function axisLabels(card: ReturnType<typeof within>) {
    const trend: HTMLElement = card.getByTestId("score-trend");
    return Array.from(trend.querySelectorAll("svg text"), (node) => node.textContent).filter(
      (text) => text === "Partial audit",
    );
  }

  function stat(card: ReturnType<typeof within>, label: string) {
    return card.getByText(label).nextElementSibling?.textContent;
  }

  it("in the middle: two separate segments and a labelled gap, not a point", async () => {
    const card = await scoreEvolutionCard([
      complete("run-3", "2026-11-26T10:00:00.000Z", 3, 90),
      partial("run-2", "2026-11-25T10:00:00.000Z", 2),
      complete("run-1", "2026-11-20T10:00:00.000Z", 1, 70),
    ]);

    const segments = card.getAllByTestId("score-trend-segment");
    expect(segments.map((segment) => segment.querySelectorAll("circle").length)).toEqual([1, 1]);
    // No line and no area joins run 1 to run 3 over the gap.
    expect(card.getByTestId("score-trend").querySelectorAll("path, polygon")).toHaveLength(0);
    expect(trendTitles(card)).toEqual(["Run #1: 70 · Claude CLI", "Run #3: 90 · Claude CLI"]);
    expect(axisLabels(card)).toHaveLength(1);
    expect(
      card.getByText("Dashed line: a partial audit, with no overall score."),
    ).toBeInTheDocument();
    expect(tableRows(card)).toEqual([
      ["Run #1 · Claude CLI", "70/100"],
      ["Run #2 · Claude CLI", "Partial audit"],
      ["Run #3 · Claude CLI", "90/100"],
    ]);
  });

  it("counts in none of best, worst and average", async () => {
    const card = await scoreEvolutionCard([
      complete("run-3", "2026-11-26T10:00:00.000Z", 3, 90),
      partial("run-2", "2026-11-25T10:00:00.000Z", 2),
      complete("run-1", "2026-11-20T10:00:00.000Z", 1, 70),
    ]);

    expect([stat(card, "Best"), stat(card, "Worst"), stat(card, "Avg")]).toEqual(["90", "70", "80"]);
  });

  it("draws one line and one area per stretch of complete runs", async () => {
    const card = await scoreEvolutionCard([
      complete("run-5", "2026-11-28T10:00:00.000Z", 5, 85),
      complete("run-4", "2026-11-27T10:00:00.000Z", 4, 80),
      partial("run-3", "2026-11-26T10:00:00.000Z", 3),
      complete("run-2", "2026-11-25T10:00:00.000Z", 2, 75),
      complete("run-1", "2026-11-20T10:00:00.000Z", 1, 70),
    ]);

    const trend = card.getByTestId("score-trend");
    expect(trend.querySelectorAll("path")).toHaveLength(2);
    expect(trend.querySelectorAll("polygon")).toHaveLength(2);
    // The first area ends under run 2, before the gap.
    const xs = (polygon: Element) =>
      polygon.getAttribute("points")!.split(" ").map((point) => Number(point.split(",")[0]));
    const [first, second] = Array.from(trend.querySelectorAll("polygon"), xs);
    expect(Math.max(...first)).toBeLessThan(Math.min(...second));
  });

  it("as the last run: the older score is not called the last one", async () => {
    const card = await scoreEvolutionCard([
      partial("run-2", "2026-11-25T10:00:00.000Z", 2),
      complete("run-1", "2026-11-20T10:00:00.000Z", 1, 82),
    ]);

    expect(trendTitles(card)).toEqual(["Run #1: 82 · Claude CLI"]);
    expect(axisLabels(card)).toHaveLength(1);
    expect(card.queryByText(/· last/)).toBeNull();
  });

  it("runs next to each other share one label", async () => {
    const card = await scoreEvolutionCard([
      complete("run-4", "2026-11-27T10:00:00.000Z", 4, 80),
      partial("run-3", "2026-11-26T10:00:00.000Z", 3),
      partial("run-2", "2026-11-25T10:00:00.000Z", 2),
      complete("run-1", "2026-11-20T10:00:00.000Z", 1, 70),
    ]);

    expect(axisLabels(card)).toHaveLength(1);
    expect(tableRows(card).filter(([, score]) => score === "Partial audit")).toHaveLength(2);
  });

  it("alone: says why there is no score", async () => {
    const card = await scoreEvolutionCard([partial("run-1", "2026-11-25T10:00:00.000Z", 1)]);

    expect(
      card.getByText("No score to plot yet. A partial audit has no overall score."),
    ).toBeInTheDocument();
    expect(card.queryByText("No runs yet")).toBeNull();
    expect(card.queryByText(/one run so far/i)).toBeNull();
  });
});
