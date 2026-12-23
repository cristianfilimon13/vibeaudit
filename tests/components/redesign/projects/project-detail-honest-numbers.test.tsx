import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The project page shows only numbers that come from data: no invented delta,
// no "fix N critical" hint, no fake "previous" radar series, no "run just
// finished" crumb on an old run. "Configure prompts" appears only when the
// server says the session can open the prompts page (role ADMIN).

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
const OLDER_RUN_DATE = "2026-11-10T10:00:00.000Z";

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
    comparativeBaselineRunId: "run-1",
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    auditRuns: [completedRun("run-1", RUN_DATE)],
    ...overrides,
  };
}

function emptyProjectDetail(overrides: Record<string, unknown> = {}) {
  return projectDetail({
    latestScores: [],
    liveGrade: null,
    overallCleanupEffort: null,
    latestCompletedRunId: null,
    comparativeBaselineRunId: null,
    auditRuns: [],
    ...overrides,
  });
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

function pageText(): string {
  return document.body.textContent ?? "";
}

function configurePromptsLinks(): HTMLElement[] {
  return screen
    .queryAllByRole("link")
    .filter((link) => link.getAttribute("href") === `/projects/${PROJECT_SLUG}/prompts`);
}

describe("project page shows only numbers from data", () => {
  it("one completed run, 0 critical: no grade hint, no delta, no 'vs #' control, no 'run just finished'", async () => {
    // A stored compare preference from an older build must not bring back
    // the invented `score - 8` series.
    window.localStorage.setItem("vibeaudit:dashboard:compare", "true");

    await renderLoaded(projectDetail());

    const text = pageText();
    expect(text).not.toMatch(/fix \S+ critical/i);
    expect(text).not.toMatch(/fewer than run/i);
    expect(text).not.toContain("▲ 0");
    expect(text).not.toContain("▲");
    expect(text).not.toContain("▼");
    expect(text).not.toMatch(/run just finished/i);
    expect(text).not.toMatch(/vs #/);
    expect(screen.queryByRole("columnheader", { name: /delta|vs #/i })).toBeNull();

    // The only switch left is the opt-in comparative run, not a "vs #N" chart toggle.
    const switches = screen.queryAllByRole("switch");
    expect(switches.map((control) => control.getAttribute("aria-label"))).toEqual([
      "Track changes since run #1",
    ]);

    expect(screen.getByTestId("current-series")).toBeInTheDocument();
    expect(screen.queryByTestId("previous-series")).toBeNull();
  });

  it("two completed runs: still no delta and no 'vs #' header", async () => {
    await renderLoaded(
      projectDetail({
        latestCompletedRunId: "run-2",
        comparativeBaselineRunId: "run-2",
        auditRuns: [completedRun("run-2", RUN_DATE), completedRun("run-1", OLDER_RUN_DATE)],
      })
    );

    const text = pageText();
    expect(text).not.toMatch(/fewer than run/i);
    expect(text).not.toMatch(/vs #/);
    expect(text).not.toContain("▲");
    expect(text).not.toContain("▼");
    expect(text).not.toMatch(/fix \S+ critical/i);
    expect(text).not.toMatch(/run just finished/i);
  });

  it("keeps the Compare audits link once the project has two completed audits", async () => {
    await renderLoaded(
      projectDetail({
        latestCompletedRunId: "run-2",
        comparativeBaselineRunId: "run-2",
        auditRuns: [completedRun("run-2", RUN_DATE), completedRun("run-1", OLDER_RUN_DATE)],
      })
    );

    const link = screen.getByRole("link", { name: /compare audits/i });
    expect(link).toHaveAttribute("href", `/projects/${PROJECT_SLUG}/compare`);
  });
});

// A partial run has no overall grade. The stored grade of the run, and a mean of the
// domains that were audited, must not stand in for it anywhere on the page.
describe("the latest completed run is partial", () => {
  const COVERAGE = {
    basis: "plan",
    planned: 3,
    evaluated: 2,
    notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
    complete: false,
  };
  const MESSAGE = "Partial audit · 2 of 3 domains audited. DevOps failed.";
  const PARTIAL_ARCHIVE_TEXT =
    "This audit is partial. The archive also includes the domains that were not audited.";

  function domainScore(domain: string, overrides: Record<string, unknown> = {}) {
    return {
      domain,
      outcome: "EVALUATED",
      score: 85,
      grade: "B",
      cleanupEffort: "M",
      findingsCount: 1,
      severityCounts: zeroCritical,
      ...overrides,
    };
  }

  const NO_NUMBERS = {
    score: null,
    grade: null,
    cleanupEffort: null,
    findingsCount: 0,
    severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
  };

  function partialProject(overrides: Record<string, unknown> = {}) {
    return projectDetail({
      coverage: COVERAGE,
      latestScores: [
        domainScore("SECURITY"),
        domainScore("PERFORMANCE"),
        domainScore("DEVOPS", { ...NO_NUMBERS, outcome: "FAILED" }),
      ],
      liveGrade: { grade: null, score: null, cleanupEffort: null, allClear: false },
      overallCleanupEffort: null,
      auditRuns: [
        {
          ...completedRun("run-1", RUN_DATE),
          overallGrade: "A",
          overallGradeRefined: "A",
          trendScore: null,
          partial: true,
        },
      ],
      ...overrides,
    });
  }

  function hero(): HTMLElement {
    return screen
      .getByRole("heading", { level: 1, name: "Alpha App" })
      .closest("section") as HTMLElement;
  }

  function section(title: string): HTMLElement {
    return screen
      .getByRole("heading", { level: 2, name: title })
      .closest("section") as HTMLElement;
  }

  it("shows no overall grade, although the run stores an A", async () => {
    await renderLoaded(partialProject());

    expect(screen.queryByRole("img", { name: "Grade A" })).toBeNull();
    expect(within(hero()).queryByRole("img", { name: /^grade/i })).toBeNull();
    // No "Score 85 / 100" in the hero, no "B · 85/100" in the chart.
    expect(pageText()).not.toMatch(/\/ 100/);
    expect(pageText()).not.toMatch(/[A-F] · \d+\/100/);
  });

  it("says how much was audited in the place of the grade, with a link to the domain", async () => {
    await renderLoaded(partialProject());

    expect(within(hero()).getByText(MESSAGE)).toBeInTheDocument();
    const link = within(hero()).getByRole("link", { name: "DevOps" });
    expect(link.getAttribute("href")).toContain(
      `/projects/${PROJECT_SLUG}/runs/run-1-slug/domains/devops`
    );
  });

  // A run from before the domain plans can have no active result at all.
  it("asks for a new audit when the run recorded no domain", async () => {
    await renderLoaded(
      partialProject({
        coverage: { basis: "rows", planned: 0, evaluated: 0, notEvaluated: [], complete: false },
        latestScores: [],
      })
    );

    expect(hero()).toHaveTextContent(
      "The latest audit recorded no domain. Start a new audit to give this project a grade."
    );
    expect(hero()).not.toHaveTextContent(/re-audit the domain/i);
  });

  it("lists the domain as not audited, first, and counts the areas of the response", async () => {
    await renderLoaded(partialProject());

    const domains = section("Domains");
    expect(within(domains).getByText(/^3 areas/)).toBeInTheDocument();
    const rows = within(domains).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("DevOps");
    expect(rows[0]).toHaveTextContent("Not audited · The audit of this domain did not finish.");
    expect(within(rows[0]).queryByRole("img", { name: /^grade/i })).toBeNull();
  });

  it("draws the chart from the audited domains only", async () => {
    await renderLoaded(partialProject());

    const matrix = section("Code quality matrix");
    expect(within(matrix).getByText("2 of 3 domains")).toBeInTheDocument();
    const cells = within(within(matrix).getByRole("table"))
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.textContent);
    expect(cells).toEqual(["Security85/100", "Performance85/100"]);
  });

  it("marks the domain as not audited in the sidebar", async () => {
    await renderLoaded(partialProject());

    const items = setContextMock.mock.calls
      .map(([context]) => context)
      .findLast((context) => context.kind === "domains").items;
    expect(
      items.map((item: { id: string; notAudited?: boolean }) => [item.id, item.notAudited === true])
    ).toEqual([
      ["DEVOPS", true],
      ["PERFORMANCE", false],
      ["SECURITY", false],
    ]);
  });

  it("says that the archive has no grade", async () => {
    await renderLoaded(partialProject());

    fireEvent.click(screen.getByRole("button", { name: /download all findings/i }));

    expect(await screen.findByText(PARTIAL_ARCHIVE_TEXT)).toBeInTheDocument();
  });

  it("a complete run keeps its grade, and the areas come from the response", async () => {
    await renderLoaded(
      projectDetail({
        coverage: { ...COVERAGE, planned: 2, notEvaluated: [], complete: true },
        latestScores: [domainScore("SECURITY"), domainScore("PERFORMANCE")],
      })
    );

    expect(within(hero()).getByRole("img", { name: "Grade B" })).toBeInTheDocument();
    expect(within(hero()).getByText("80 / 100")).toBeInTheDocument();
    expect(within(section("Domains")).getByText("2 areas · click any to drill in")).toBeInTheDocument();
    expect(within(section("Code quality matrix")).getByText("2 domains")).toBeInTheDocument();
    expect(pageText()).not.toMatch(/partial audit/i);
  });

  // A failed first run leaves the project with nothing to average.
  it("shows no score for a project whose only run failed", async () => {
    await renderLoaded(
      emptyProjectDetail({
        coverage: null,
        latestScores: [domainScore("SECURITY", { ...NO_NUMBERS, outcome: null })],
        auditRuns: [{ ...completedRun("run-1", RUN_DATE), status: "FAILED", overallGrade: "A" }],
      })
    );

    expect(pageText()).not.toMatch(/\d+ \/ 100/);
    expect(within(hero()).getByText("No grade yet.")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Grade A" })).toBeNull();
  });
});

describe("Configure prompts follows canConfigurePrompts", () => {
  it("hides Configure prompts for a USER (canConfigurePrompts: false)", async () => {
    await renderLoaded(projectDetail({ canConfigurePrompts: false }));

    expect(screen.queryByText(/configure prompts/i)).toBeNull();
    expect(configurePromptsLinks()).toHaveLength(0);
  });

  it("treats a missing canConfigurePrompts as false", async () => {
    const detail = projectDetail();
    delete (detail as { canConfigurePrompts?: boolean }).canConfigurePrompts;
    await renderLoaded(detail);

    expect(screen.queryByText(/configure prompts/i)).toBeNull();
    expect(configurePromptsLinks()).toHaveLength(0);
  });

  it("shows Configure prompts for an ADMIN (canConfigurePrompts: true)", async () => {
    await renderLoaded(projectDetail({ canConfigurePrompts: true }));

    const link = screen.getByRole("link", { name: /configure prompts/i });
    expect(link).toHaveAttribute("href", `/projects/${PROJECT_SLUG}/prompts`);
  });

  it("project without runs, USER: no Configure prompts in the header or the hero", async () => {
    await renderLoaded(emptyProjectDetail({ canConfigurePrompts: false }));

    expect(screen.getByRole("heading", { level: 2, name: /ready to audit alpha app/i })).toBeInTheDocument();
    expect(screen.queryByText(/configure prompts/i)).toBeNull();
    expect(configurePromptsLinks()).toHaveLength(0);
  });

  it("project without runs, ADMIN: Configure prompts in the header and the hero", async () => {
    await renderLoaded(emptyProjectDetail({ canConfigurePrompts: true }));

    const links = configurePromptsLinks();
    expect(links.map((link) => link.textContent?.trim())).toEqual([
      "Configure prompts",
      "Configure prompts first",
    ]);
    const hero = screen
      .getByRole("heading", { level: 2, name: /ready to audit alpha app/i })
      .closest("section");
    expect(hero).not.toBeNull();
    expect(within(hero as HTMLElement).getByText(/in Configure prompts/)).toBeInTheDocument();
  });
});

// The project page is the only way into Project Settings, where Delete lives.
// Without this link a broken project could not be removed from the UI.
describe("Project settings link", () => {
  function settingsLinks(): HTMLElement[] {
    return screen
      .queryAllByRole("link")
      .filter((link) => link.getAttribute("href") === `/projects/${PROJECT_SLUG}/settings`);
  }

  it("links to Project Settings on a project with a completed run", async () => {
    await renderLoaded(projectDetail());

    const link = screen.getByRole("link", { name: /^settings$/i });
    expect(link).toHaveAttribute("href", `/projects/${PROJECT_SLUG}/settings`);
  });

  it("links to Project Settings on a project without runs", async () => {
    await renderLoaded(emptyProjectDetail());

    expect(settingsLinks()).toHaveLength(1);
  });

  it("links to Project Settings on a project whose only run failed", async () => {
    await renderLoaded(
      emptyProjectDetail({
        auditRuns: [
          {
            id: "run-failed",
            slug: "run-failed-slug",
            status: "FAILED",
            engine: "claude_cli",
            engineModel: null,
            overallGrade: null,
            createdAt: RUN_DATE,
            completedAt: null,
          },
        ],
      })
    );

    expect(settingsLinks()).toHaveLength(1);
  });

  it("shows the link to a USER, not only to an ADMIN", async () => {
    await renderLoaded(projectDetail({ canConfigurePrompts: false }));

    expect(settingsLinks()).toHaveLength(1);
  });
});

// The hero has two jobs. Project navigation sits top right; everything that
// configures the next run sits in one "Next run" strip, next to Run audit.
describe("Next run strip", () => {
  function strip(): HTMLElement {
    return screen.getByRole("group", { name: "Next run" });
  }

  it("holds the run options and Run audit, not the project links", async () => {
    await renderLoaded(projectDetail({ canConfigurePrompts: true }));

    const group = strip();
    expect(within(group).getByRole("switch", { name: "Track changes since run #1" })).toBeEnabled();
    expect(within(group).getByRole("button", { name: /^run audit$/i })).toBeInTheDocument();
    expect(within(group).queryByRole("link")).toBeNull();

    const nav = screen.getByRole("navigation", { name: "Project" });
    // One completed audit: Compare sits in the nav, disabled until a second one.
    expect(within(nav).getByRole("button", { name: /compare audits/i })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: /configure prompts/i })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: /^settings$/i })).toBeInTheDocument();
  });

  it("names the run that track changes compares against", async () => {
    await renderLoaded(
      projectDetail({
        latestCompletedRunId: "run-2",
        comparativeBaselineRunId: "run-2",
        auditRuns: [completedRun("run-2", RUN_DATE), completedRun("run-1", OLDER_RUN_DATE)],
      })
    );

    expect(within(strip()).getByText("Track changes since run #2")).toBeInTheDocument();
  });

  it("shows the estimate next to Run audit, not inside its label", async () => {
    await renderLoaded(projectDetail());

    expect(await within(strip()).findByTestId("run-estimate")).toHaveTextContent("~$1.00-$2.00");
    expect(within(strip()).getByRole("button", { name: /^run audit$/i })).toBeInTheDocument();
  });

  it("shows the engine picker in the strip when engine select is allowed", async () => {
    await renderLoaded(projectDetail({ allowEngineSelect: true, isSuperAdmin: true }));

    expect(within(strip()).getByRole("combobox", { name: /audit engine/i })).toBeInTheDocument();
  });

  it("without a completed run, keeps track changes visible but disabled, with the reason", async () => {
    await renderLoaded(
      projectDetail({
        latestCompletedRunId: null,
        comparativeBaselineRunId: null,
        auditRuns: [
          {
            id: "run-failed",
            slug: "run-failed-slug",
            status: "FAILED",
            engine: "claude_cli",
            engineModel: null,
            overallGrade: null,
            createdAt: RUN_DATE,
            completedAt: null,
          },
        ],
      })
    );

    const toggle = within(strip()).getByRole("switch", { name: "Track changes" });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(within(strip()).getByText(/needs a completed run first/i)).toBeInTheDocument();
  });

  it("while an audit runs, hides the run options and says when they come back", async () => {
    await renderLoaded(
      projectDetail({
        allowEngineSelect: true,
        isSuperAdmin: true,
        auditRuns: [
          {
            id: "run-live",
            slug: "run-live-slug",
            status: "RUNNING",
            engine: "claude_cli",
            engineModel: null,
            overallGrade: null,
            createdAt: RUN_DATE,
            completedAt: null,
          },
          completedRun("run-1", OLDER_RUN_DATE),
        ],
      })
    );

    const group = strip();
    expect(within(group).queryByRole("switch")).toBeNull();
    expect(within(group).queryByRole("combobox")).toBeNull();
    expect(within(group).getByText(/options come back when the current audit ends/i)).toBeInTheDocument();
  });
});

// [Bug] Compare audits stays clickable with fewer than two completed runs.
// The project page linked to the compare picker with one completed audit; a
// FAILED run does not count as an audit to compare. The two-audit link case is
// "keeps the Compare audits link" above.
describe("project page Compare audits", () => {
  function compareLinks(): HTMLElement[] {
    return screen
      .queryAllByRole("link")
      .filter((link) => link.getAttribute("href") === `/projects/${PROJECT_SLUG}/compare`);
  }

  it("is disabled and says why with one completed audit and one failed run", async () => {
    await renderLoaded(
      projectDetail({
        auditRuns: [
          completedRun("run-1", RUN_DATE),
          { ...completedRun("run-2", OLDER_RUN_DATE), status: "FAILED", overallGrade: null },
        ],
      })
    );

    expect(compareLinks()).toEqual([]);
    const button = screen.getByRole("button", { name: "Compare audits" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(
      expect.stringContaining("Compare needs two completed audits. This project has 1.")
    );
  });
});
