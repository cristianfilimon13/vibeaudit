import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The GitHub App was turned off on the instance (the six GITHUB_APP_* vars
// removed) after GitHub App projects existed. No GitHub sign-in is registered
// then, so a Connect / Reconnect GitHub would land on the login form. The
// project page says the App is off and what to do instead.

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

const mockSignIn = vi.hoisted(() => vi.fn());
const routerMock = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
const activeRunsValue = { runs: [], byProjectId: new Map(), isLoading: false };

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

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

const MAIN_RUN = {
  id: "run-1",
  slug: "run-1-slug",
  runNumber: 1,
  status: "COMPLETED",
  engine: "claude_cli",
  engineModel: null,
  engineLabel: "Claude CLI",
  branch: "main",
  headSha: "1abcdef0123456789",
  offMain: false,
  overallGrade: "B",
  trendScore: 80,
  overallCleanupEffort: "M",
  createdAt: "2026-11-11T10:00:00.000Z",
  completedAt: "2026-11-11T10:00:00.000Z",
};

function projectDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: PROJECT_ID,
    name: "Alpha App",
    repoPath: "https://github.com/acme/alpha-app",
    repoType: "github_app",
    installationId: "123",
    githubRepoId: "456",
    disconnectedAt: null,
    disconnectReason: null,
    githubAccountLinked: false,
    useByok: false,
    branch: "main",
    hasBranches: false,
    githubAppSlug: null,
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
    branchBaselines: [],
    auditEngineDefault: "claude_cli",
    isSuperAdmin: false,
    allowEngineSelect: false,
    canConfigurePrompts: false,
    budget: { currentSpend: 0, effectiveCap: 10, estimatedFullRunCost: 2 },
    auditRuns: [MAIN_RUN],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const fetchMock = vi.fn();

function serve(detail: ReturnType<typeof projectDetail>, launchRefusal: unknown) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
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
    if (url === `/api/projects/${PROJECT_ID}/runs` && init?.method === "POST") {
      return jsonResponse(launchRefusal, 409);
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
  vi.clearAllMocks();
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

async function renderPage(
  overrides: Record<string, unknown> = {},
  launchRefusal: unknown = { error: "github_not_linked" }
) {
  serve(projectDetail(overrides), launchRefusal);
  render(<ProjectDashboardPage />);
  await screen.findByRole("heading", { level: 1, name: "Alpha App" });
  const strip = within(screen.getByRole("group", { name: "Next run" }));
  await strip.findByTestId("run-estimate");
  return strip;
}

const signInButtons = () => screen.queryAllByRole("button", { name: /^(Connect|Reconnect) GitHub$/ });

describe("project page with the GitHub App off", () => {
  it("says the App is off and offers Change source, not Connect GitHub, to an owner with no GitHub account", async () => {
    await renderPage();

    expect(screen.getByText("The GitHub App is off on this instance.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change source/i })).toBeInTheDocument();
    expect(signInButtons()).toEqual([]);
    expect(
      screen.queryByText("Connect your GitHub account to audit this project.")
    ).not.toBeInTheDocument();
  });

  // The App check runs on every audit: a linked account does not help while
  // the App is off.
  it("says the App is off to an owner whose GitHub account is linked", async () => {
    await renderPage({ githubAccountLinked: true });

    expect(screen.getByText("The GitHub App is off on this instance.")).toBeInTheDocument();
    expect(signInButtons()).toEqual([]);
  });

  it.each(["github_not_linked", "github_reauth_required"])(
    "toasts a %s launch refusal without a GitHub sign-in",
    async (code) => {
      const strip = await renderPage({}, { error: code });

      fireEvent.click(strip.getByRole("button", { name: "Run audit" }));

      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      const [message, options] = vi.mocked(toast.error).mock.calls.at(-1) as unknown as [
        string,
        { action?: unknown } | undefined,
      ];
      expect(options?.action).toBeUndefined();
      expect(message).toMatch(/GitHub App is off/i);
    }
  );
});

describe("project page with the GitHub App on", () => {
  it("keeps Connect GitHub for an owner with no GitHub account", async () => {
    await renderPage({ githubAppSlug: "example-app" });

    expect(
      screen.getByText("Connect your GitHub account to audit this project.")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    expect(mockSignIn).toHaveBeenCalledWith("github", expect.any(Object));
    expect(screen.queryByText("The GitHub App is off on this instance.")).not.toBeInTheDocument();
  });

  it("keeps the Connect GitHub action on a github_not_linked launch refusal", async () => {
    const strip = await renderPage({ githubAppSlug: "example-app" });

    fireEvent.click(strip.getByRole("button", { name: "Run audit" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const [, options] = vi.mocked(toast.error).mock.calls.at(-1) as unknown as [
      string,
      { action?: { label: string } } | undefined,
    ];
    expect(options?.action?.label).toBe("Connect GitHub");
  });
});
