import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockUseParams = vi.hoisted(() => vi.fn());
const mockPush = vi.hoisted(() => vi.fn());
const runProgressProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);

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
    resolveRunId: () => "run-1",
    resolveRunSlug: () => "2026-05-23",
  }),
}));

vi.mock("@/components/audit/run-progress", () => ({
  RunProgress: (props: Record<string, unknown>) => {
    runProgressProps.push(props);
    return <div />;
  },
}));
vi.mock("@/components/audit/run-progress-bar", () => ({ RunProgressBar: () => <div /> }));
vi.mock("@/components/audit/spinning-domain-indicator", () => ({
  SpinningDomainIndicator: () => <div />,
}));
vi.mock("@/components/audit/live-stream-log", () => ({ LiveStreamLog: () => <div /> }));
vi.mock("@/components/audit/domain-grade", () => ({ DomainGrade: () => <div /> }));
vi.mock("@/components/findings/finding-list", () => ({ FindingList: () => <div /> }));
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

function result(id: string, domain: string, grade: string, counts: Record<string, number>) {
  return {
    id,
    grade,
    score: null,
    markdownRaw: "# Report",
    tokensUsed: 100,
    durationMs: 60_000,
    auditPrompt: { domain, name: domain },
    _count: { findings: Object.values(counts).reduce((a, b) => a + b, 0) },
    severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0, ...counts },
    sourceCounts: { LLM: 1, STATIC_ANALYZER: 0 },
  };
}

function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    runNumber: 3,
    status: "COMPLETED",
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
    costSummary: {
      actualCostUsd: 8.6,
      actualCostMode: "ledger",
      estimatedCostUsd: 1.1,
      estimatedCostLowUsd: 0.55,
      estimatedCostHighUsd: 1.65,
      estimatedTokens: 800_000,
      estimateBasis: "model",
      totalTokens: 2_400_000,
      durationMs: 120_000,
      domainCount: 2,
      engine: "claude_cli",
    },
    refinementRun: null,
    project: { id: "project-1", name: "Acme API", _count: { auditRuns: 2 } },
    results: [
      result("result-a", "ARCHITECTURE", "B", { LOW: 2 }),
      result("result-s", "SECURITY", "D", { CRITICAL: 1, HIGH: 3 }),
    ],
    staticAnalyzerRuns: [],
    previousRunId: null,
    comparisonSummary: null,
    ...overrides,
  };
}

function mockFetch(run: Record<string, unknown>) {
  global.fetch = vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.includes("/findings/status-summary")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          visibleByStatus: { OPEN: 6, RESOLVED: 0, FIXED: 0, ACCEPTED_RISK: 0, FALSE_POSITIVE: 0 },
          eligible: { markAllAsResolved: 6, recheckResolved: 0 },
        }),
      });
    }
    if (url.includes("/api/runs/run-1/findings")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: [] }) });
    }
    if (url.includes("/api/projects/project-1/runs")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: [] }) });
    }
    return Promise.resolve({ ok: true, json: async () => run });
  }) as unknown as typeof fetch;
}

describe("run detail layout", () => {
  beforeEach(() => {
    mockPush.mockReset();
    runProgressProps.length = 0;
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23" });
  });

  it("names the run in the hero with the project crumb and a Completed pill", async () => {
    mockFetch(makeRun());

    render(<RunDetailPage />);

    expect(await screen.findByRole("heading", { level: 1, name: "Run #3" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Acme API" })).toHaveAttribute("href", "/projects/project-1");
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /compare audits/i })).toHaveAttribute(
      "href",
      "/projects/project-1/compare"
    );
    // The phase grid only repeats "every domain finished" on a completed run.
    expect(runProgressProps).toHaveLength(0);
  });

  it("falls back to a generic title when the run has no number", async () => {
    mockFetch(makeRun({ runNumber: null }));

    render(<RunDetailPage />);

    expect(await screen.findByRole("heading", { level: 1, name: "Audit run" })).toBeInTheDocument();
  });

  it("shows All findings and Domains, worst domain first", async () => {
    mockFetch(makeRun());

    render(<RunDetailPage />);

    expect(await screen.findByRole("heading", { name: "All findings" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Domains" })).toBeInTheDocument();
    const rows = document.querySelectorAll("tr[data-domain]");
    expect(Array.from(rows).map((row) => row.getAttribute("data-domain"))).toEqual([
      "SECURITY",
      "ARCHITECTURE",
    ]);
    expect(screen.getByRole("button", { name: /bulk actions/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /view all findings/i })).toHaveAttribute(
      "href",
      "/projects/project-1/runs/2026-05-23/findings"
    );
  });

  // A11y M-07: each row holds a link to its domain page (a screen reader finds
  // a control, and the link opens in a new tab), instead of a clickable `<tr>`.
  it("links each domain row to the domain page on a completed run", async () => {
    mockFetch(makeRun());

    render(<RunDetailPage />);

    await screen.findByRole("heading", { name: "Domains" });
    const security = document.querySelector('tr[data-domain="SECURITY"]') as HTMLElement;
    const architecture = document.querySelector('tr[data-domain="ARCHITECTURE"]') as HTMLElement;
    expect(within(security).getByRole("link", { name: "Security" })).toHaveAttribute(
      "href",
      "/projects/project-1/runs/2026-05-23/domains/security"
    );
    expect(within(architecture).getByRole("link", { name: "Architecture" })).toHaveAttribute(
      "href",
      "/projects/project-1/runs/2026-05-23/domains/architecture"
    );
    // The row itself no longer takes the click, the Enter key or a tab stop.
    expect(security).not.toHaveAttribute("tabindex");
    fireEvent.click(security);
    fireEvent.keyDown(architecture, { key: "Enter" });
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("puts the run cost in the rail and says how far it went over the estimate", async () => {
    mockFetch(makeRun());

    render(<RunDetailPage />);

    const rail = await screen.findByRole("complementary", { name: "Run details" });
    expect(within(rail).getByText("$8.60")).toBeInTheDocument();
    expect(within(rail).getByText("7.8× the estimate.")).toBeInTheDocument();
  });

  it("shows the comparative counts inside the hero", async () => {
    mockFetch(
      makeRun({
        previousRunId: "run-0",
        comparisonSummary: { resolvedCount: 4, carriedCount: 9, newCount: 2 },
      })
    );

    render(<RunDetailPage />);

    const hero = (await screen.findByRole("heading", { level: 1, name: "Run #3" })).closest("section");
    expect(hero).not.toBeNull();
    expect(within(hero as HTMLElement).getByText("Resolved since last")).toBeInTheDocument();
    expect(within(hero as HTMLElement).getByText("New this run")).toBeInTheDocument();
  });

  it("names the full audit scope in the hero while the run is live", async () => {
    mockFetch(
      makeRun({
        status: "RUNNING",
        overallGrade: null,
        overallCleanupEffort: null,
        completedAt: null,
        expectedDomainCount: 16,
        results: [result("result-a", "ARCHITECTURE", "B", { LOW: 2 })],
      })
    );

    render(<RunDetailPage />);

    const hero = (await screen.findByRole("heading", { level: 1, name: "Run #3" })).closest(
      "section"
    ) as HTMLElement;
    expect(within(hero).getByText(/· 16 domains$/)).toBeInTheDocument();
    expect(within(hero).queryByText(/· 1 domains$/)).toBeNull();
  });

  it("says which findings the All findings count holds", async () => {
    mockFetch(makeRun());

    render(<RunDetailPage />);

    const section = (await screen.findByRole("heading", { name: "All findings" })).closest(
      "section"
    ) as HTMLElement;
    expect(
      within(section).getByText(
        "Counts the open and resolved findings, the ones that set the grade. View all findings also lists the fixed, accepted-risk and false-positive ones."
      )
    ).toBeInTheDocument();
    // The hint names the run only: the breakdown below already gives the count.
    expect(within(section).queryByText(/Run #3 · \d+ findings?/)).toBeNull();
  });

  // An analyzer that completed with findings did not "pass": the card says it
  // completed, and the findings count says what it found.
  it("says an analyzer completed, never that it passed", async () => {
    mockFetch(
      makeRun({
        staticAnalyzerRuns: [
          {
            id: "sa-1",
            analyzerId: "semgrep",
            analyzerVersion: "1.0.0",
            status: "COMPLETED",
            durationMs: 1200,
            findingsCreated: 3,
            errorMessage: null,
          },
          {
            id: "sa-2",
            analyzerId: "gitleaks",
            analyzerVersion: "8.0.0",
            status: "FAILED",
            durationMs: 300,
            findingsCreated: 0,
            errorMessage: "binary missing",
          },
        ],
      })
    );

    render(<RunDetailPage />);

    const section = (await screen.findByRole("heading", { name: "Static analysis" })).closest(
      "section"
    ) as HTMLElement;
    expect(within(section).getByText("1 / 2 completed · 3 findings")).toBeInTheDocument();
    expect(within(section).getByText("completed")).toBeInTheDocument();
    expect(within(section).queryByText(/passed/)).toBeNull();
  });

  it("drops the floating bottom bar", async () => {
    mockFetch(makeRun());

    render(<RunDetailPage />);

    await screen.findByRole("heading", { level: 1, name: "Run #3" });
    expect(screen.queryByRole("link", { name: "Skip to results" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Back to projects" })).toBeNull();
  });
});
