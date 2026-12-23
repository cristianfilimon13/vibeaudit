import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUseParams = vi.hoisted(() => vi.fn());
const runProgressProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useRouter: () => ({ push: vi.fn() }),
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
    resolveRunSlug: () => "2026-11-25",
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
  SpinningDomainIndicator: () => <span data-testid="domain-spinner" />,
}));
vi.mock("@/components/audit/live-stream-log", () => ({ LiveStreamLog: () => <div /> }));
vi.mock("@/components/audit/domain-grade", () => ({ DomainGrade: () => <span /> }));
vi.mock("@/components/findings/finding-list", () => ({ FindingList: () => <div /> }));
vi.mock("@/components/reports/markdown-report", () => ({ MarkdownReport: () => <div /> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import RunDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/page";

// The plan the runner wrote for a real run (2026-11-25, Claude CLI).
const RUN_PLAN = [
  ["ARCHITECTURE"],
  ["SECURITY", "CODE_QUALITY", "PERFORMANCE"],
  ["DATA_MANAGEMENT", "BUSINESS_RULES", "ERROR_HANDLING", "INTEGRATIONS", "DEPENDENCIES"],
  ["SCALABILITY", "LOGGING", "TESTING", "DEVOPS"],
  ["API_DOCUMENTATION", "ACCESSIBILITY"],
  ["SYSTEM_GUIDE"],
];
const RUN_ORDER = RUN_PLAN.flat();
// The API lists the active domains in `domain asc` (enum) order.
const ENUM_ORDER = [
  "SECURITY",
  "ARCHITECTURE",
  "PERFORMANCE",
  "TESTING",
  "BUSINESS_RULES",
  "DEPENDENCIES",
  "DEVOPS",
  "CODE_QUALITY",
  "API_DOCUMENTATION",
  "ACCESSIBILITY",
  "ERROR_HANDLING",
  "DATA_MANAGEMENT",
  "SCALABILITY",
  "INTEGRATIONS",
  "LOGGING",
  "SYSTEM_GUIDE",
];

function result(domain: string, failed = false) {
  return {
    id: `result-${domain}`,
    grade: failed ? null : "C",
    score: null,
    markdownRaw: "# Report",
    domainFailed: failed,
    failureReason: failed ? "The engine timed out." : null,
    tokensUsed: 100,
    durationMs: 600_000,
    auditPrompt: { domain, name: domain },
    _count: { findings: 2 },
    severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
    sourceCounts: { LLM: 0, STATIC_ANALYZER: 0 },
    hiddenCount: 0,
  };
}

// Default: 12 of 16 domains finished, DEVOPS in progress (the run seen live at 15:52).
function makeFetch({
  failedDomain,
  finishedCount = 12,
  inFlightDomains = ["DEVOPS"],
  run = {},
}: {
  failedDomain?: string;
  finishedCount?: number;
  inFlightDomains?: string[];
  run?: Record<string, unknown>;
} = {}) {
  const results = RUN_ORDER.slice(0, finishedCount)
    .map((domain) => result(domain, domain === failedDomain))
    .sort((a, b) => ENUM_ORDER.indexOf(a.auditPrompt.domain) - ENUM_ORDER.indexOf(b.auditPrompt.domain));

  return vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.includes("/api/runs/run-1/findings/status-summary")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          visibleByStatus: { OPEN: 0, RESOLVED: 0, FIXED: 0, ACCEPTED_RISK: 0, FALSE_POSITIVE: 0 },
          eligible: { markAllAsResolved: 0, recheckResolved: 0 },
        }),
      });
    }
    if (url.includes("/api/runs/run-1/findings")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: [] }) });
    }

    return Promise.resolve({
      ok: true,
      json: async () => ({
        id: "run-1",
        status: "RUNNING",
        retryCount: 1,
        engine: "claude_cli",
        overallGrade: null,
        errorMessage: null,
        createdAt: "2026-11-24T22:59:42.000Z",
        startedAt: "2026-11-25T00:52:33.000Z",
        completedAt: null,
        currentPhase: 4,
        isSuperAdmin: false,
        expectedDomainCount: 16,
        activeDomains: ENUM_ORDER,
        promptProgress: null,
        auditProgress: { order: RUN_ORDER, inFlightDomains },
        costSummary: {
          actualCostUsd: 0,
          actualCostMode: "ledger",
          estimatedCostUsd: null,
          estimatedCostLowUsd: null,
          estimatedCostHighUsd: null,
          estimatedTokens: null,
          estimateBasis: null,
          totalTokens: 0,
          durationMs: 0,
          domainCount: finishedCount,
          engine: "claude_cli",
        },
        refinementRun: null,
        project: { id: "project-1", name: "Project 1", _count: { auditRuns: 1 } },
        results,
        staticAnalyzerRuns: [],
        phasePlan: RUN_PLAN,
        ...run,
      }),
    }) as unknown as Response;
  }) as unknown as typeof fetch;
}

function liveRows() {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-domain]"));
}

function liveRow(domain: string) {
  const row = liveRows().find((button) => button.dataset.domain === domain);
  if (!row) throw new Error(`no live row for ${domain}`);
  return row;
}

describe("run detail live domains panel", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-25" });
    runProgressProps.length = 0;
  });

  it("lists the domain in progress first, then every other domain in run order", async () => {
    global.fetch = makeFetch();

    render(<RunDetailPage />);
    await waitFor(() => expect(screen.getByText("Audit running")).toBeInTheDocument());

    // The panel scrolls: at the 13th place the domain in progress is out of view.
    expect(liveRows().map((row) => row.dataset.domain)).toEqual([
      "DEVOPS",
      ...RUN_ORDER.filter((domain) => domain !== "DEVOPS"),
    ]);

    const devops = liveRow("DEVOPS");
    expect(devops.dataset.state).toBe("active");
    expect(devops).toHaveTextContent("analysing…");
    expect(devops.querySelector("[data-testid='domain-spinner']")).not.toBeNull();

    for (const domain of ["API_DOCUMENTATION", "ACCESSIBILITY", "SYSTEM_GUIDE"]) {
      expect(liveRow(domain).dataset.state).toBe("pending");
    }
    expect(liveRow("TESTING").dataset.state).toBe("done");
  });

  it("puts every domain in progress first, in run order, on a parallel engine", async () => {
    global.fetch = makeFetch({
      finishedCount: 10,
      inFlightDomains: ["LOGGING", "TESTING", "DEVOPS"],
    });

    render(<RunDetailPage />);
    await waitFor(() => expect(screen.getByText("Audit running")).toBeInTheDocument());

    const order = liveRows().map((row) => row.dataset.domain);
    expect(order.slice(0, 3)).toEqual(["LOGGING", "TESTING", "DEVOPS"]);
    expect(order.slice(3)).toEqual(
      RUN_ORDER.filter((domain) => !["LOGGING", "TESTING", "DEVOPS"].includes(domain))
    );
    expect(screen.getAllByText(/analysing…/)).toHaveLength(3);
  });

  // The audit progress exists only while the run is RUNNING.
  it.each(["PARSING", "REFINING", "RECONCILING"])(
    "lists the domains the run planned while it is %s, not today's active ones",
    async (status) => {
      global.fetch = makeFetch({
        run: {
          status,
          auditProgress: null,
          activeDomains: ["ACCESSIBILITY"],
          phasePlan: [["SECURITY"], ["TESTING"]],
          expectedDomainCount: 2,
          results: [result("SECURITY")],
        },
      });

      render(<RunDetailPage />);
      await waitFor(() => expect(screen.getAllByText("Testing").length).toBeGreaterThan(0));

      expect(screen.queryByText("Accessibility")).toBeNull();
    },
  );

  it("shows a failed domain as failed, not as analysing", async () => {
    global.fetch = makeFetch({ failedDomain: "BUSINESS_RULES" });

    render(<RunDetailPage />);
    await waitFor(() => expect(screen.getByText("Audit running")).toBeInTheDocument());

    const failed = liveRow("BUSINESS_RULES");
    expect(failed.dataset.state).toBe("failed");
    expect(failed).not.toHaveTextContent("analysing…");
    expect(screen.getAllByText(/analysing…/)).toHaveLength(1);
  });

  it("keeps the failure on the rail when refinement assigns a grade during reconciliation", async () => {
    global.fetch = makeFetch({
      run: {
        status: "RECONCILING",
        auditProgress: null,
        results: [{ ...result("SECURITY", true), grade: "A" }],
      },
    });

    render(<RunDetailPage />);

    const rail = await screen.findByRole("list", { name: "Progress by domain" });
    expect(within(rail).getByRole("listitem", { name: "Security: failed" })).toBeInTheDocument();
  });

  it("says why each domain of a canceled run has no result", async () => {
    global.fetch = makeFetch({
      finishedCount: 10,
      failedDomain: "SECURITY",
      run: {
        status: "CANCELED",
        auditProgress: null,
        completedAt: "2026-11-25T03:10:00.000Z",
        // The prompts of today are not the plan of the run.
        activeDomains: ["SECURITY"],
      },
    });

    render(<RunDetailPage />);

    const rail = await screen.findByRole("list", { name: "Progress by domain" });
    expect(within(rail).getAllByRole("listitem")).toHaveLength(16);
    expect(within(rail).getByRole("listitem", { name: "Security: failed" })).toHaveTextContent(
      "The engine timed out."
    );
    expect(within(rail).getByRole("listitem", { name: "DevOps: failed" })).toHaveTextContent(
      "No result was recorded for this domain."
    );
  });

  // A completed run shows a "Completed" pill and no phase grid; the grid
  // stays on every other non-live status and reads the run's own plan.
  it("gives the header phase grid the run's plan on a failed run", async () => {
    global.fetch = makeFetch({
      finishedCount: 10,
      run: { status: "FAILED", currentPhase: 4, auditProgress: null, completedAt: "2026-11-25T03:10:00.000Z" },
    });

    render(<RunDetailPage />);

    await waitFor(() => expect(runProgressProps.at(-1)?.status).toBe("FAILED"));
    expect(runProgressProps.at(-1)?.phases).toEqual(RUN_PLAN);
  });

  // A11y L-05: the failure banner appeared without an announcement.
  it("announces the run failure banner", async () => {
    global.fetch = makeFetch({
      finishedCount: 10,
      run: {
        status: "FAILED",
        currentPhase: 4,
        auditProgress: null,
        completedAt: "2026-11-25T03:10:00.000Z",
        errorMessage: "The audit engine timed out",
      },
    });

    render(<RunDetailPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The audit engine timed out");
  });

  it("shows no phase grid on a finished run", async () => {
    global.fetch = makeFetch({
      finishedCount: 16,
      run: { status: "COMPLETED", currentPhase: 6, auditProgress: null, completedAt: "2026-11-25T03:10:00.000Z" },
    });

    render(<RunDetailPage />);

    expect(await screen.findByText("Completed")).toBeInTheDocument();
    expect(runProgressProps).toHaveLength(0);
  });

  it("lists the domain being tailored first while the prompts are generated", async () => {
    // The API lists the domains in enum order; LOGGING is 15th of 16.
    global.fetch = makeFetch({
      finishedCount: 0,
      run: {
        status: "PREPARING_PROMPTS",
        currentPhase: null,
        phasePlan: null,
        auditProgress: null,
        startedAt: null,
        promptProgress: {
          doneDomains: ENUM_ORDER.slice(0, 14),
          failedDomains: [],
          currentDomain: "LOGGING",
        },
      },
    });

    render(<RunDetailPage />);

    const rail = await screen.findByRole("list", { name: "Progress by domain" });
    const names = within(rail)
      .getAllByRole("listitem")
      .map((item) => item.getAttribute("aria-label"));
    expect(names[0]).toBe("Logging: in progress");
    expect(names).toHaveLength(16);
    expect(names.at(-1)).toBe("System Guide: waiting");
  });
});
