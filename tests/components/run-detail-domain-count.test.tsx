import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    resolveRunId: () => "run-1",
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
vi.mock("@/components/findings/finding-list", () => ({ FindingList: () => <div /> }));
vi.mock("@/components/reports/markdown-report", () => ({ MarkdownReport: () => <div /> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import RunDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/page";

// B8: an in-progress run with 3 of 12 domains complete must render "3/12", driven
// by the API's expectedDomainCount — not the old hardcoded "/16".
function makeFetch(
  expectedDomainCount: number,
  overrides: Record<string, unknown> = {}
) {
  const gradedResults = ["SECURITY", "ARCHITECTURE", "PERFORMANCE"].map((domain, i) => ({
    id: `result-${i}`,
    grade: "B",
    score: 84,
    markdownRaw: "# Report",
    domainFailed: false,
    tokensUsed: 100,
    durationMs: 1000,
    auditPrompt: { domain, name: domain },
    _count: { findings: 0 },
    severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
    sourceCounts: { LLM: 0, STATIC_ANALYZER: 0 },
    hiddenCount: 0,
  }));

  return vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.includes("/api/runs/run-1/findings/status-summary")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          visibleByStatus: {
            OPEN: 0,
            RESOLVED: 0,
            FIXED: 0,
            ACCEPTED_RISK: 0,
            FALSE_POSITIVE: 0,
          },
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
        status: "PENDING", // runActive && !isLiveMode → "n/target domains complete" block
        retryCount: 0,
        engine: "claude_sdk",
        overallGrade: null,
        errorMessage: null,
        createdAt: "2026-05-23T00:00:00.000Z",
        startedAt: "2026-05-23T00:00:00.000Z",
        completedAt: null,
        currentPhase: null,
        isSuperAdmin: false,
        expectedDomainCount,
        costSummary: {
          actualCostUsd: 0,
          actualCostMode: "ledger",
          estimatedCostUsd: null,
          estimatedCostLowUsd: null,
          estimatedCostHighUsd: null,
          estimatedTokens: null,
          estimateBasis: null,
          totalTokens: 0,
          durationMs: 1000,
          domainCount: 3,
          engine: "claude_sdk",
        },
        refinementRun: null,
        project: { id: "project-1", name: "Project 1", _count: { auditRuns: 1 } },
        results: gradedResults,
        staticAnalyzerRuns: [],
        ...overrides,
      }),
    }) as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("run detail domain count (B8)", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23" });
  });

  it("renders progress against the live expectedDomainCount, not a hardcoded 16", async () => {
    global.fetch = makeFetch(12);

    render(<RunDetailPage />);

    await waitFor(() => {
      expect(
        screen.getByText(
          (_, el) => el?.tagName === "P" && el.textContent === "3/12 domains complete"
        )
      ).toBeInTheDocument();
    });

    // The old hardcoded denominator must be gone.
    expect(
      screen.queryByText(
        (_, el) => el?.tagName === "P" && el.textContent === "3/16 domains complete"
      )
    ).toBeNull();
  });

  it("shows one row per domain while the prompts are tailored, with a note on what a check means", async () => {
    global.fetch = makeFetch(3, {
      status: "PREPARING_PROMPTS",
      results: [],
      activeDomains: ["ARCHITECTURE", "SECURITY", "TESTING"],
      promptProgress: { doneDomains: ["ARCHITECTURE"], failedDomains: [], currentDomain: "SECURITY" },
    });

    render(<RunDetailPage />);

    await waitFor(() => {
      expect(
        screen.getByText(
          (_, el) =>
            el?.tagName === "P" && el.textContent === "1/3 domains tailored to your stack"
        )
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("listitem", { name: "Architecture: done" })).toBeInTheDocument();
    expect(screen.getByRole("listitem", { name: "Security: in progress" })).toBeInTheDocument();
    expect(screen.getByRole("listitem", { name: "Testing: waiting" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "A check means the domain is ready to audit. Grades come after the audit runs."
      )
    ).toBeInTheDocument();
    expect(
      screen.queryByText((_, el) => el?.tagName === "P" && el.textContent === "0/3 domains complete")
    ).toBeNull();
  });

  it("shows the audit state per domain once the run is queued for the audit", async () => {
    global.fetch = makeFetch(4, {
      activeDomains: ["ARCHITECTURE", "SECURITY", "PERFORMANCE", "TESTING"],
    });

    render(<RunDetailPage />);

    await waitFor(() => {
      expect(screen.getByRole("listitem", { name: "Security: done" })).toBeInTheDocument();
    });
    expect(screen.getByRole("listitem", { name: "Testing: waiting" })).toBeInTheDocument();
    expect(
      screen.queryByText(
        "A check means the domain is ready to audit. Grades come after the audit runs."
      )
    ).toBeNull();
  });

  // The run has no plan and no active prompt yet: nothing to divide by.
  it.each([
    ["RUNNING", "3 domains complete", undefined],
    ["PENDING", "0 domains complete", []],
  ])(
    "shows no percent, ETA or NaN on a %s run without a denominator",
    async (status, progress, results) => {
      global.fetch = makeFetch(0, {
        status,
        auditProgress: null,
        activeDomains: [],
        ...(results && { results }),
      });

      render(<RunDetailPage />);

      const bar = await screen.findByRole("progressbar", { name: "Overall audit progress" });
      expect(bar).not.toHaveAttribute("aria-valuenow");
      expect(screen.getAllByText(new RegExp(progress)).length).toBeGreaterThan(0);
      expect(document.body.textContent).not.toMatch(
        /NaN|Infinity|%|remaining|calculating|\/0\b|of 0\b|· 0 domains(?! complete)/
      );
    }
  );

  it("keeps a domain without a result waiting while the run is active", async () => {
    global.fetch = makeFetch(4, {
      status: "RUNNING",
      auditProgress: {
        order: ["ARCHITECTURE", "SECURITY", "PERFORMANCE", "TESTING"],
        inFlightDomains: [],
      },
      coverage: {
        basis: "plan",
        planned: 4,
        evaluated: 3,
        notEvaluated: [{ domain: "TESTING", outcome: "MISSING" }],
        complete: false,
      },
    });

    render(<RunDetailPage />);
    await screen.findByText("Audit running");

    const row = document.querySelector('button[data-domain="TESTING"]');
    expect(row).toHaveAttribute("data-state", "pending");
    expect(document.body.textContent).not.toMatch(
      /Partial audit|Not audited|No result was recorded/
    );
  });
});
