import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A11y M-03 / M-04 / M-07 (2026-11-28 audit) on the run page: the skeleton
// said nothing, the overall count changed silently, relaunch and the findings
// load dropped a failed response, the analyzer error lived only in `title`,
// and a domain row was a `<tr>` with a click handler and no control inside.

const mockUseParams = vi.hoisted(() => vi.fn());
const mockPush = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useRouter: () => ({ push: mockPush }),
  notFound: () => {
    throw new Error("notFound");
  },
}));

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: vi.fn() }),
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "project-1",
    projectSlug: "project-1",
    resolveRunId: (slug: string) => slug === "2026-05-24" ? "run-2" : "run-1",
    resolveRunSlug: () => "2026-05-23",
  }),
}));

vi.mock("@/components/audit/run-progress", () => ({ RunProgress: () => <div /> }));
vi.mock("@/components/audit/run-progress-bar", () => ({ RunProgressBar: () => <div /> }));
vi.mock("@/components/audit/spinning-domain-indicator", () => ({
  SpinningDomainIndicator: () => <div />,
}));
vi.mock("@/components/audit/live-stream-log", () => ({ LiveStreamLog: () => <div /> }));
vi.mock("@/components/audit/domain-grade", () => ({ DomainGrade: () => <div /> }));
vi.mock("@/components/findings/finding-list", () => ({
  FindingList: ({ findings }: { findings: unknown[] }) => (
    <div data-testid="finding-list" data-count={findings.length} />
  ),
}));
vi.mock("@/components/reports/markdown-report", () => ({ MarkdownReport: () => <div /> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import RunDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/page";

// The Radix select of the run switcher measures with ResizeObserver; jsdom has none.
beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

const RUN_ORDER = [
  "ARCHITECTURE",
  "SECURITY",
  "CODE_QUALITY",
  "PERFORMANCE",
  "DATA_MANAGEMENT",
  "BUSINESS_RULES",
  "ERROR_HANDLING",
  "INTEGRATIONS",
  "DEPENDENCIES",
  "SCALABILITY",
  "LOGGING",
  "TESTING",
  "DEVOPS",
  "API_DOCUMENTATION",
  "ACCESSIBILITY",
  "SYSTEM_GUIDE",
];

function result(domain: string, grade: string | null = "C", markdownRaw = "# Report") {
  return {
    id: `result-${domain}`,
    grade,
    score: null,
    markdownRaw,
    tokensUsed: 100,
    durationMs: 60_000,
    auditPrompt: { domain, name: domain },
    _count: { findings: 1 },
    severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 1, LOW: 0, INFO: 0 },
    sourceCounts: { LLM: 1, STATIC_ANALYZER: 0 },
  };
}

function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    runNumber: 3,
    status: "COMPLETED",
    failedPhase: null,
    retryCount: 0,
    engine: "claude_cli",
    overallGrade: "C",
    overallCleanupEffort: "M",
    errorMessage: null,
    createdAt: "2026-05-23T09:30:00.000Z",
    startedAt: "2026-05-23T09:30:00.000Z",
    completedAt: "2026-05-23T10:10:00.000Z",
    currentPhase: 6,
    isSuperAdmin: false,
    expectedDomainCount: 16,
    activeDomains: RUN_ORDER,
    promptProgress: null,
    auditProgress: null,
    costSummary: {
      actualCostUsd: 1,
      actualCostMode: "ledger",
      estimatedCostUsd: 1,
      estimatedCostLowUsd: 0.5,
      estimatedCostHighUsd: 1.5,
      estimatedTokens: 1000,
      estimateBasis: "model",
      totalTokens: 1000,
      durationMs: 1000,
      domainCount: 2,
      engine: "claude_cli",
    },
    refinementRun: null,
    project: { id: "project-1", name: "Acme API", _count: { auditRuns: 1 } },
    results: [result("ARCHITECTURE", "B"), result("SECURITY", "D")],
    staticAnalyzerRuns: [],
    previousRunId: null,
    comparisonSummary: null,
    ...overrides,
  };
}

function liveRun(finishedCount: number, overrides: Record<string, unknown> = {}) {
  return makeRun({
    status: "RUNNING",
    completedAt: null,
    currentPhase: 2,
    overallGrade: null,
    auditProgress: { order: RUN_ORDER, inFlightDomains: [RUN_ORDER[finishedCount] ?? "LOGGING"] },
    results: RUN_ORDER.slice(0, finishedCount).map((domain) => result(domain)),
    ...overrides,
  });
}

type FindingsReply = (url: string) => Promise<Response> | Response;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch({
  run,
  findings = () => jsonResponse({ data: [] }),
  onStart,
}: {
  run: () => Record<string, unknown>;
  findings?: FindingsReply;
  onStart?: () => Promise<Response> | Response;
}) {
  const fetchMock = vi.fn().mockImplementation(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/projects/project-1/runs" && init?.method === "POST") {
      return onStart ? onStart() : jsonResponse({ id: "run-2", slug: "2026-05-24" }, 201);
    }
    if (url.includes("/findings/status-summary")) {
      return jsonResponse({
        visibleByStatus: { OPEN: 0, RESOLVED: 0, FIXED: 0, ACCEPTED_RISK: 0, FALSE_POSITIVE: 0 },
        eligible: { markAllAsResolved: 0, recheckResolved: 0 },
      });
    }
    if (url.includes("/api/runs/run-1/findings")) return findings(url);
    if (url.includes("/api/projects/project-1/runs")) return jsonResponse({ data: [] });
    return jsonResponse(run());
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  mockPush.mockReset();
  vi.mocked(toast.error).mockReset();
  mockUseParams.mockReturnValue({ runSlug: "2026-05-23" });
});

afterEach(() => {
  vi.useRealTimers();
});

function row(domain: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`tr[data-domain="${domain}"]`);
  if (!found) throw new Error(`No row for ${domain}`);
  return found;
}

describe("run page loading skeleton (M-03)", () => {
  it("names what loads, in a status region", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));

    render(<RunDetailPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading audit run");
  });
});

describe("run page domain rows (M-07)", () => {
  it("links each row of a completed run to its domain page", async () => {
    mockFetch({ run: () => makeRun() });

    render(<RunDetailPage />);
    await screen.findByRole("heading", { name: "Domains" });

    expect(within(row("SECURITY")).getByRole("link", { name: "Security" })).toHaveAttribute(
      "href",
      "/projects/project-1/runs/2026-05-23/domains/security"
    );
    expect(row("SECURITY")).not.toHaveAttribute("tabindex");
    fireEvent.click(row("SECURITY"));
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("makes each row of a live run a toggle button that follows the selected domain", async () => {
    mockFetch({ run: () => makeRun({ status: "PENDING", completedAt: null }) });

    render(<RunDetailPage />);
    await screen.findByRole("heading", { name: "Domains" });

    expect(screen.queryAllByRole("link", { name: /^(Architecture|Security)$/ })).toHaveLength(0);
    const architecture = within(row("ARCHITECTURE")).getByRole("button", { name: "Architecture" });
    const security = within(row("SECURITY")).getByRole("button", { name: "Security" });
    // The first result is selected when the page loads.
    expect(architecture).toHaveAttribute("aria-pressed", "true");
    expect(security).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(security);

    await waitFor(() => expect(security).toHaveAttribute("aria-pressed", "true"));
    expect(architecture).toHaveAttribute("aria-pressed", "false");
    expect(mockPush).not.toHaveBeenCalled();
  });
});

describe("run page overall count (M-03)", () => {
  function overallRegion(): HTMLElement {
    const region = screen
      .getAllByRole("status")
      .find((element) => /domains complete, \d+%/.test(element.textContent ?? ""));
    if (!region) throw new Error("No live region with the overall count");
    return region;
  }

  it("announces the count through a polite live region that stays mounted between polls", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let finished = 4;
    mockFetch({ run: () => liveRun(finished) });

    render(<RunDetailPage />);
    await screen.findByText("Audit running");

    const region = overallRegion();
    expect(region).toHaveTextContent("4 of 16 domains complete, 25%");
    // `role="status"` is a polite live region.
    expect(region).toHaveAttribute("role", "status");

    finished = 5;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    // The same node changes its text: a region that mounts with its text is
    // not announced reliably, a region whose text changes is.
    await waitFor(() => expect(overallRegion()).toHaveTextContent("5 of 16 domains complete, 31%"));
    expect(overallRegion()).toBe(region);
  });

  it("does not put the elapsed time in the live region", async () => {
    mockFetch({ run: () => liveRun(4) });

    render(<RunDetailPage />);
    await screen.findByText("Audit running");

    expect(overallRegion().textContent).not.toMatch(/Started|remaining|\bago\b/);
  });
});

describe("run page status region (M-03, 2026-12-01 audit)", () => {
  /** The page-level region: the only one outside the phase progress and the cards. */
  function pageRegion(): HTMLElement {
    const region = document.querySelector<HTMLElement>('[role="status"][data-run-status]');
    if (!region) throw new Error("No page-level status region");
    return region;
  }

  async function poll() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
  }

  it("announces the completion in a region that was already mounted", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let current: Record<string, unknown> = liveRun(15);
    mockFetch({ run: () => current });

    render(<RunDetailPage />);
    await screen.findByText("Audit running");
    const region = pageRegion();
    expect(region).toHaveTextContent("15 of 16 domains complete, 94%");

    current = makeRun({
      liveGrade: {
        overall: {
          grade: "C",
          cleanupEffort: "M",
          score: 70,
          counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 1, LOW: 0, INFO: 0 },
        },
        domains: {},
      },
    });
    await poll();

    await waitFor(() => expect(region).toHaveTextContent("Audit complete. Grade C."));
    expect(pageRegion()).toBe(region);
  });

  it("announces the completion of a run that has no grade", async () => {
    mockFetch({ run: () => makeRun({ overallGrade: null }) });

    render(<RunDetailPage />);
    await screen.findByRole("heading", { name: "Domains" });

    expect(pageRegion().textContent).toBe("Audit complete.");
  });

  it("announces the count of tailored domains, then the audited ones", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let current: Record<string, unknown> = makeRun({
      status: "PREPARING_PROMPTS",
      completedAt: null,
      results: [],
      promptProgress: {
        doneDomains: RUN_ORDER.slice(0, 3),
        failedDomains: [],
        currentDomain: "PERFORMANCE",
      },
    });
    mockFetch({ run: () => current });

    render(<RunDetailPage />);
    const region = await waitFor(() => pageRegion());
    expect(region).toHaveTextContent("3 of 16 domains tailored to your stack");

    current = liveRun(1);
    await poll();

    await waitFor(() => expect(region).toHaveTextContent("1 of 16 domains complete, 6%"));
    expect(pageRegion()).toBe(region);
  });

  it("leaves a failed run to its alert", async () => {
    mockFetch({ run: () => makeRun({ status: "FAILED", errorMessage: "Timed out" }) });

    render(<RunDetailPage />);
    await screen.findByRole("alert");

    expect(pageRegion()).toBeEmptyDOMElement();
  });
});

describe("run page error text (M-02, 2026-12-01 audit)", () => {
  it("uses the text colour that keeps 4.5:1 on the tint", async () => {
    mockFetch({
      run: () =>
        makeRun({
          status: "FAILED",
          errorMessage: "Monthly cap exceeded",
          results: [result("ARCHITECTURE", "B")],
        }),
    });

    render(<RunDetailPage />);
    const alert = await screen.findByRole("alert");

    for (const text of [
      within(alert).getByText("Monthly cap exceeded"),
      within(alert).getByText(/Check the project cap before starting a new run/),
    ]) {
      expect(text).toHaveClass("text-red-700", "dark:text-destructive");
      expect(text.className).not.toMatch(/(^| )text-destructive/);
    }
  });
});

describe("run page live domain buttons (M-10, 2026-12-01 audit)", () => {
  function domainButton(domain: string): HTMLElement {
    const found = document.querySelector<HTMLElement>(`button[data-domain="${domain}"]`);
    if (!found) throw new Error(`No button for ${domain}`);
    return found;
  }

  it("exposes the selected domain and keeps its cue on an active domain", async () => {
    mockFetch({ run: () => liveRun(1) });

    render(<RunDetailPage />);
    await screen.findByText("Audit running");
    const done = domainButton("ARCHITECTURE");
    const active = domainButton("SECURITY");
    expect(active).toHaveAttribute("data-state", "active");
    expect(done).toHaveAttribute("aria-pressed", "true");
    expect(active).toHaveAttribute("aria-pressed", "false");
    const cue = done.className.split(" ").filter((c) => c.startsWith("shadow-"));
    expect(cue).toHaveLength(1);
    expect(active).not.toHaveClass(cue[0]);

    fireEvent.click(active);

    await waitFor(() => expect(active).toHaveAttribute("aria-pressed", "true"));
    expect(done).toHaveAttribute("aria-pressed", "false");
    expect(active).toHaveClass(cue[0]);
    expect(done).not.toHaveClass(cue[0]);
  });
});

describe("run page relaunch (M-03)", () => {
  const failedRun = () =>
    makeRun({
      status: "FAILED",
      errorMessage: "The audit engine timed out",
      results: [
        result("ARCHITECTURE", "B"),
        result("SECURITY", null, "# Security Audit Failed\n\nError: timeout"),
      ],
    });

  async function renderFailed(onStart: () => Promise<Response> | Response) {
    mockFetch({ run: failedRun, onStart });
    render(<RunDetailPage />);
    return screen.findByRole("button", { name: "Start a new run" });
  }

  it("shows the server's error inline, links it to the button and toasts it", async () => {
    const message = "This run has already completed. Start a new run to audit again.";
    const button = await renderFailed(() => jsonResponse({ error: message }, 409));

    fireEvent.click(button);

    const inline = await screen.findByText(message);
    expect(inline).toHaveAttribute("role", "alert");
    expect(button).toHaveAttribute("aria-describedby", inline.id);
    expect(toast.error).toHaveBeenCalledWith(message);
    // Nothing else changed: the run is still FAILED.
    expect(screen.getByRole("button", { name: "Start a new run" })).toBeEnabled();
  });

  it("falls back to a short message when the response has no error field", async () => {
    const button = await renderFailed(() => new Response("Bad gateway", { status: 502 }));

    fireEvent.click(button);

    const inline = await screen.findByText("Couldn't start the audit. Try again.");
    expect(inline).toHaveAttribute("role", "alert");
    expect(toast.error).toHaveBeenCalledWith("Couldn't start the audit. Try again.");
  });

  it("shows the fallback when the request itself fails", async () => {
    const button = await renderFailed(() => Promise.reject(new TypeError("Failed to fetch")));

    fireEvent.click(button);

    expect(await screen.findByText("Couldn't start the audit. Try again.")).toHaveAttribute(
      "role",
      "alert"
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("clears the error on the next attempt", async () => {
    let attempt = 0;
    const button = await renderFailed(() => {
      attempt += 1;
      return attempt === 1
        ? jsonResponse({ error: "Could not queue the run." }, 500)
        : new Promise<Response>(() => {});
    });

    fireEvent.click(button);
    await screen.findByText("Could not queue the run.");

    fireEvent.click(screen.getByRole("button", { name: "Start a new run" }));

    await waitFor(() => expect(screen.queryByText("Could not queue the run.")).toBeNull());
    expect(button).not.toHaveAttribute("aria-describedby");
  });

  it("opens a fresh run and leaves the failed report unchanged", async () => {
    const button = await renderFailed(() => jsonResponse({ id: "run-2", slug: "2026-05-24" }, 201));

    fireEvent.click(button);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/projects/project-1/runs/2026-05-24"));
    expect(screen.queryByText("Audit pending")).toBeNull();
    expect(document.getElementById("launch-error")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("run page findings load (M-03)", () => {
  const pendingRun = () => makeRun({ status: "PENDING", completedAt: null });

  it("shows an alert with Retry when the findings request fails, and recovers", async () => {
    let healthy = false;
    mockFetch({
      run: pendingRun,
      findings: () => (healthy ? jsonResponse({ data: [] }) : jsonResponse({ error: "boom" }, 500)),
    });

    render(<RunDetailPage />);

    const alert = await screen.findByText("Couldn't load findings.");
    expect(alert).toHaveAttribute("role", "alert");
    expect(screen.queryByTestId("finding-list")).toBeNull();

    healthy = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.queryByText("Couldn't load findings.")).toBeNull());
    expect(screen.getByTestId("finding-list")).toBeInTheDocument();
  });

  it("shows the same alert when the request throws", async () => {
    mockFetch({
      run: pendingRun,
      findings: () => Promise.reject(new TypeError("Failed to fetch")),
    });

    render(<RunDetailPage />);

    expect(await screen.findByText("Couldn't load findings.")).toHaveAttribute("role", "alert");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("shows the alert in place of the live stream while the audit runs", async () => {
    mockFetch({
      run: () => liveRun(4),
      findings: () => jsonResponse({ error: "boom" }, 500),
    });

    render(<RunDetailPage />);

    expect(await screen.findByText("Couldn't load findings.")).toHaveAttribute("role", "alert");
  });

  it("shows no alert when the findings load", async () => {
    mockFetch({ run: pendingRun });

    render(<RunDetailPage />);
    await screen.findByTestId("finding-list");

    expect(screen.queryByText("Couldn't load findings.")).toBeNull();
  });

  it("ignores a late failure of a request that a newer one replaced", async () => {
    let failArchitecture: (error: Error) => void = () => {};
    const fetchMock = mockFetch({
      run: pendingRun,
      findings: (url) =>
        url.includes("domain=ARCHITECTURE")
          ? new Promise<Response>((_, reject) => {
              failArchitecture = reject;
            })
          : jsonResponse({ data: [] }),
    });

    render(<RunDetailPage />);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("domain=ARCHITECTURE"))
    );
    // The user moves to Security; its findings load.
    fireEvent.click(within(row("SECURITY")).getByRole("button", { name: "Security" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("domain=SECURITY"))
    );

    await act(async () => {
      failArchitecture(new TypeError("Failed to fetch"));
    });

    expect(screen.queryByText("Couldn't load findings.")).toBeNull();
    expect(screen.getByTestId("finding-list")).toBeInTheDocument();
  });
});

describe("run page findings replies", () => {
  const pendingRun = () => makeRun({ status: "PENDING", completedAt: null });
  const oneFinding = () => jsonResponse({ data: [{ id: "finding-1" }] });

  it("shows a slow reply that a poll overlapped", async () => {
    // A live run polls every 5 s, and each poll asks for the findings again.
    // A reply slower than 5 s must still land.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const replies: Array<(response: Response) => void> = [];
    const fetchMock = mockFetch({
      run: pendingRun,
      findings: () =>
        new Promise<Response>((resolve) => {
          replies.push(resolve);
        }),
    });
    const findingCalls = () =>
      fetchMock.mock.calls.filter(([input]) => String(input).includes("/api/runs/run-1/findings?"));

    render(<RunDetailPage />);
    await waitFor(() => expect(findingCalls()).toHaveLength(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await waitFor(() => expect(findingCalls()).toHaveLength(2));

    await act(async () => {
      replies[0](oneFinding());
    });

    await waitFor(() =>
      expect(screen.getByTestId("finding-list")).toHaveAttribute("data-count", "1")
    );
  });

  it("drops a late reply for a domain the user left, while the new one loads", async () => {
    let answerArchitecture: (response: Response) => void = () => {};
    const fetchMock = mockFetch({
      run: pendingRun,
      findings: (url) =>
        new Promise<Response>((resolve) => {
          if (url.includes("domain=ARCHITECTURE")) answerArchitecture = resolve;
        }),
    });

    render(<RunDetailPage />);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("domain=ARCHITECTURE"))
    );
    fireEvent.click(within(row("SECURITY")).getByRole("button", { name: "Security" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("domain=SECURITY"))
    );

    // Security has not answered yet. The Architecture findings must not show.
    await act(async () => {
      answerArchitecture(oneFinding());
    });

    expect(screen.getByTestId("finding-list")).toHaveAttribute("data-count", "0");
  });
});

describe("run page analyzer error (M-04)", () => {
  it("shows the analyzer's error as visible text, not in a title", async () => {
    mockFetch({
      run: () =>
        makeRun({
          staticAnalyzerRuns: [
            {
              id: "sa-1",
              analyzerId: "semgrep",
              analyzerVersion: "1.0",
              status: "FAILED",
              durationMs: 1200,
              findingsCreated: 0,
              errorMessage: "semgrep exited with code 2",
            },
          ],
        }),
    });

    render(<RunDetailPage />);

    const message = await screen.findByText("semgrep exited with code 2");
    expect(message).toBeVisible();
    expect(message).not.toHaveClass("sr-only");
    expect(message).not.toHaveAttribute("title");
    expect(screen.getByText("semgrep")).not.toHaveAttribute("title");
  });

  it("shows no error line for an analyzer that finished clean", async () => {
    mockFetch({
      run: () =>
        makeRun({
          staticAnalyzerRuns: [
            {
              id: "sa-2",
              analyzerId: "eslint",
              analyzerVersion: "9.0",
              status: "COMPLETED",
              durationMs: 800,
              findingsCreated: 2,
              errorMessage: null,
            },
          ],
        }),
    });

    render(<RunDetailPage />);

    const table = (await screen.findByText("eslint")).closest("table") as HTMLElement;
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(table.querySelectorAll("p")).toHaveLength(0);
  });
});
