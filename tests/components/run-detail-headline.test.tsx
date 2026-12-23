import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { DOMAIN_ORDER } from "@/lib/domain-labels";

// The headline summed zero findings on a run that had not produced any yet and
// claimed "Clean bill of health". An unfinished run must say it is in progress.
function makeFetch(status: string, extra: Record<string, unknown> = {}) {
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
        status,
        retryCount: 0,
        engine: "claude_cli",
        overallGrade: null,
        errorMessage: null,
        createdAt: "2026-11-23T00:00:00.000Z",
        startedAt: null,
        completedAt: null,
        currentPhase: null,
        isSuperAdmin: false,
        expectedDomainCount: 12,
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
          domainCount: 0,
          engine: "claude_cli",
        },
        refinementRun: null,
        project: { id: "project-1", name: "Project 1", _count: { auditRuns: 1 } },
        results: [],
        staticAnalyzerRuns: [],
        ...extra,
      }),
    }) as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("run detail headline on an unfinished run", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-23" });
  });

  it("does not claim a clean bill of health while the run is PREPARING_CLONE", async () => {
    global.fetch = makeFetch("PREPARING_CLONE");

    render(<RunDetailPage />);

    expect(
      await screen.findByText("Check-up in progress — findings show up as each area finishes."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Clean bill of health — nothing left to fix.")).toBeNull();
  });
});

describe("run detail, the code of the run", () => {
  const NOTE = "Not on the main branch. This run does not count in the project grade.";

  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-23" });
  });

  it("shows branch@sha and, off the main branch, why the project grade does not move", async () => {
    global.fetch = makeFetch("COMPLETED", {
      branch: "fix/auth",
      headSha: "0123456789abcdef",
      offMain: true,
    });

    render(<RunDetailPage />);

    expect(await screen.findByText(/ · fix\/auth@0123456/)).toBeInTheDocument();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it("shows no note on a run of the main branch", async () => {
    global.fetch = makeFetch("COMPLETED", {
      branch: "main",
      headSha: "0123456789abcdef",
      offMain: false,
    });

    render(<RunDetailPage />);

    expect(await screen.findByText(/ · main@0123456/)).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});

const NO_COUNTS = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

function gradedResult(domain: string, counts: Partial<typeof NO_COUNTS> = {}) {
  return {
    id: `result-${domain}`,
    domainFailed: false,
    failureReason: null,
    grade: "A",
    score: 96,
    cleanupEffort: "XS",
    markdownRaw: "# Report",
    tokensUsed: 10,
    durationMs: 1_000,
    auditPrompt: { domain, name: domain },
    _count: { findings: 0 },
    severityCounts: { ...NO_COUNTS, ...counts },
    sourceCounts: { LLM: 0, STATIC_ANALYZER: 0 },
  };
}

/** The header card: the grade, the score and the effort of the whole run sit here. */
async function runHeader(): Promise<HTMLElement> {
  const header = (await screen.findByRole("heading", { level: 1 })).closest("section");
  if (!header) throw new Error("The run title sits outside the header card");
  return header;
}

function liveRegion(): HTMLElement {
  const region = document.querySelector<HTMLElement>('[role="status"][data-run-status]');
  if (!region) throw new Error("No page-level status region");
  return region;
}

describe("run detail headline on a partial run", () => {
  const audited = DOMAIN_ORDER.filter((domain) => domain !== "DEVOPS");
  const coverage: RunCoverage = {
    basis: "plan",
    planned: 16,
    evaluated: 15,
    notEvaluated: [{ domain: "DEVOPS", outcome: "MISSING" }],
    complete: false,
  };
  const MESSAGE = "Partial audit · 15 of 16 domains audited. DevOps has no result.";
  const REAUDIT = "Re-audit the domain below to finish checking this project.";

  /** 15 of 16 domains, on a run whose stored columns still hold an old verdict. */
  function partialRun(extra: Record<string, unknown> = {}) {
    return {
      expectedDomainCount: 16,
      coverage,
      overallGrade: "A",
      overallScore: 96,
      overallCleanupEffort: "XS",
      baselineGrade: "C",
      liveGrade: {
        overall: { grade: null, cleanupEffort: null, score: null, counts: NO_COUNTS },
        domains: {},
      },
      results: audited.map((domain) => gradedResult(domain)),
      ...extra,
    };
  }

  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-23" });
  });

  it("shows no overall grade, score or effort", async () => {
    global.fetch = makeFetch("COMPLETED", partialRun());

    render(<RunDetailPage />);
    const header = await runHeader();

    expect(within(header).queryByRole("img", { name: /^Grade/ })).toBeNull();
    expect(within(header).queryByRole("img", { name: /^Cleanup effort/ })).toBeNull();
    expect(within(header).queryByText("Cleanup")).toBeNull();
    expect(header).not.toHaveTextContent(/96|at audit time/);
    expect(liveRegion()).not.toHaveTextContent(/Grade/);
  });

  it("says the coverage instead, on the page and in the live region", async () => {
    global.fetch = makeFetch("COMPLETED", partialRun());

    render(<RunDetailPage />);
    const header = await runHeader();

    expect(within(header).getByText(MESSAGE)).toBeInTheDocument();
    expect(within(header).getByRole("link", { name: "DevOps" })).toHaveAttribute(
      "href",
      "/projects/project-1/runs/2026-11-23/domains/devops",
    );
    expect(liveRegion()).toHaveTextContent(MESSAGE);
  });

  it.each([
    ["without findings", NO_COUNTS],
    ["with a critical finding", { ...NO_COUNTS, CRITICAL: 2 }],
  ])("asks for a re-audit %s", async (_label, counts) => {
    global.fetch = makeFetch(
      "COMPLETED",
      partialRun({
        liveGrade: {
          overall: { grade: null, cleanupEffort: null, score: null, counts },
          domains: {},
        },
      }),
    );

    render(<RunDetailPage />);

    expect(await screen.findByText(REAUDIT)).toBeInTheDocument();
    expect(screen.queryByText(/Clean bill of health|to fix before you ship/)).toBeNull();
  });
});

describe("run detail headline on a complete run", () => {
  const coverage: RunCoverage = {
    basis: "plan",
    planned: 16,
    evaluated: 16,
    notEvaluated: [],
    complete: true,
  };

  function completeRun(extra: Record<string, unknown> = {}) {
    return {
      expectedDomainCount: 16,
      coverage,
      overallGrade: "C",
      overallCleanupEffort: "L",
      baselineGrade: "C",
      liveGrade: {
        overall: { grade: "B", cleanupEffort: "M", score: 84, counts: NO_COUNTS },
        domains: {},
      },
      results: DOMAIN_ORDER.map((domain) => gradedResult(domain)),
      ...extra,
    };
  }

  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-23" });
  });

  it("shows the live grade, the effort and the improvement hint, without a coverage note", async () => {
    global.fetch = makeFetch("COMPLETED", completeRun());

    render(<RunDetailPage />);
    const header = await runHeader();

    expect(within(header).getByRole("img", { name: "Grade B" })).toBeInTheDocument();
    expect(within(header).getByRole("img", { name: "Cleanup effort M" })).toBeInTheDocument();
    expect(within(header).getByText("↑ from C at audit time")).toBeInTheDocument();
    expect(screen.getByText("Clean bill of health — nothing left to fix.")).toBeInTheDocument();
    expect(liveRegion()).toHaveTextContent("Audit complete. Grade B.");
    expect(screen.queryByText(/Partial audit/)).toBeNull();
  });

  it("does not claim a clean bill of health when the coverage is unknown", async () => {
    global.fetch = makeFetch("COMPLETED", completeRun({ coverage: null }));

    render(<RunDetailPage />);

    expect(
      await screen.findByText("No findings in the domains that were audited."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Clean bill of health/)).toBeNull();
  });

  it("shows no improvement hint without the grade at audit time", async () => {
    global.fetch = makeFetch("COMPLETED", completeRun({ baselineGrade: null }));

    render(<RunDetailPage />);
    const header = await runHeader();

    expect(within(header).getByRole("img", { name: "Grade B" })).toBeInTheDocument();
    expect(header).not.toHaveTextContent(/at audit time/);
  });

  it("does not fall back to the stored grade when the live grade is missing", async () => {
    global.fetch = makeFetch(
      "COMPLETED",
      completeRun({
        liveGrade: {
          overall: { grade: null, cleanupEffort: null, score: null, counts: NO_COUNTS },
          domains: {},
        },
      }),
    );

    render(<RunDetailPage />);
    const header = await runHeader();

    expect(within(header).getByRole("img", { name: "Grade unknown" })).toBeInTheDocument();
    expect(within(header).getByRole("img", { name: "Cleanup effort unknown" })).toBeInTheDocument();
    expect(liveRegion()).toHaveTextContent("Audit complete.");
    expect(liveRegion()).not.toHaveTextContent(/Grade/);
  });
});

describe("run detail domains table", () => {
  const FAILURE = "The engine stopped before the end of the audit.";
  const audited = DOMAIN_ORDER.filter((domain) => domain !== "DEVOPS" && domain !== "TESTING");
  const coverage: RunCoverage = {
    basis: "plan",
    planned: 16,
    evaluated: 14,
    notEvaluated: [
      { domain: "DEVOPS", outcome: "FAILED" },
      { domain: "TESTING", outcome: "MISSING" },
    ],
    complete: false,
  };

  /** DevOps failed and keeps one static finding; Testing left no result. */
  function runWithGaps(extra: Record<string, unknown> = {}) {
    return {
      expectedDomainCount: 16,
      coverage,
      phasePlan: [DOMAIN_ORDER],
      liveGrade: {
        overall: { grade: null, cleanupEffort: null, score: null, counts: NO_COUNTS },
        domains: Object.fromEntries(
          audited.map((domain) => [
            `result-${domain}`,
            { grade: "A", cleanupEffort: "S", score: 95, counts: NO_COUNTS },
          ]),
        ),
      },
      results: [
        ...audited.map((domain) => gradedResult(domain, domain === "SECURITY" ? { HIGH: 2 } : {})),
        {
          ...gradedResult("DEVOPS", { LOW: 1 }),
          domainFailed: true,
          failureReason: FAILURE,
        },
      ],
      ...extra,
    };
  }

  const tableRow = (domain: string) => {
    const row = document.querySelector<HTMLElement>(`tr[data-domain="${domain}"]`);
    if (!row) throw new Error(`No row for ${domain}`);
    return row;
  };

  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-23" });
  });

  it("puts the domains that were not audited first, with the reason and no grade", async () => {
    global.fetch = makeFetch("COMPLETED", runWithGaps());

    render(<RunDetailPage />);
    await screen.findByRole("heading", { name: "Domains" });

    const order = [...document.querySelectorAll<HTMLElement>("tr[data-domain]")].map(
      (row) => row.dataset.domain,
    );
    expect(order).toHaveLength(16);
    expect(order.slice(0, 2)).toEqual(["DEVOPS", "TESTING"]);
    expect(screen.getByText(/16 areas · not audited first/)).toBeInTheDocument();

    for (const [domain, reason] of [
      ["DEVOPS", FAILURE],
      ["TESTING", "No result was recorded for this domain."],
    ]) {
      const row = within(tableRow(domain));
      expect(row.getByText("Not audited")).toBeInTheDocument();
      expect(row.getByText(reason)).toBeInTheDocument();
      expect(row.getByText("No grade")).toBeInTheDocument();
      expect(row.queryByRole("img", { name: /^(Grade|Cleanup effort)/ })).toBeNull();
      expect(row.getByRole("link")).toHaveAttribute(
        "href",
        `/projects/project-1/runs/2026-11-23/domains/${domain.toLowerCase()}`,
      );
    }
    // The static finding of the failed domain still counts; a domain without a
    // result does not claim zero findings.
    expect(within(tableRow("DEVOPS")).queryByText("No counts")).toBeNull();
    expect(within(tableRow("TESTING")).getByText("No counts")).toBeInTheDocument();
    expect(tableRow("TESTING")).not.toHaveTextContent(/No findings/);
    expect(within(tableRow("SECURITY")).getByRole("img", { name: "Grade A" })).toBeInTheDocument();
  });

  it.each([
    ["is missing", {}],
    [
      "has no grade",
      {
        "result-SECURITY": { grade: null, cleanupEffort: null, score: null, counts: NO_COUNTS },
      },
    ],
  ])("shows no stored grade when the live domain %s", async (_label, domains) => {
    global.fetch = makeFetch(
      "COMPLETED",
      runWithGaps({
        liveGrade: {
          overall: { grade: null, cleanupEffort: null, score: null, counts: NO_COUNTS },
          domains,
        },
      }),
    );

    render(<RunDetailPage />);
    await screen.findByRole("heading", { name: "Domains" });

    const row = within(tableRow("SECURITY"));
    expect(row.getByRole("img", { name: "Grade unknown" })).toBeInTheDocument();
    expect(row.queryByRole("img", { name: /^Cleanup effort/ })).toBeNull();
  });

  it("tells in the download dialog that the archive is partial", async () => {
    global.fetch = makeFetch("COMPLETED", runWithGaps());

    render(<RunDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Download findings" }));

    expect(
      await screen.findByText(
        "This audit is partial. The archive also includes the domains that were not audited.",
      ),
    ).toBeInTheDocument();
  });

  it("lists the gaps of a failed run too, without the partial-audit message", async () => {
    global.fetch = makeFetch("FAILED", runWithGaps({ errorMessage: "The audit timed out." }));

    render(<RunDetailPage />);
    await screen.findByRole("heading", { name: "Domains" });

    expect(within(tableRow("TESTING")).getByText("Not audited")).toBeInTheDocument();
    expect(within(tableRow("TESTING")).getByRole("link", { name: "Testing" })).toBeInTheDocument();
    expect(screen.queryByText(/Partial audit/)).toBeNull();
  });

  // The findings tab of a failed domain read as a clean result: "No findings."
  it.each(["FAILED", "CANCELED"])(
    "a failed domain of a %s run links to its page and never opens the findings tab",
    async (status) => {
      const { results, ...rest } = runWithGaps();
      global.fetch = makeFetch(status, { ...rest, results: [...results].reverse() });

      render(<RunDetailPage />);
      await screen.findByRole("heading", { name: "Domains" });

      expect(within(tableRow("DEVOPS")).getByRole("link", { name: "DevOps" })).toHaveAttribute(
        "href",
        "/projects/project-1/runs/2026-11-23/domains/devops",
      );
      expect(within(tableRow("SECURITY")).getByRole("button")).toBeInTheDocument();
      // The failed domain is the first result, and it has no findings to open.
      expect(screen.getAllByRole("tab").length).toBeGreaterThan(0);

      // Only the failed domain has a result: nothing is left to select.
      cleanup();
      global.fetch = makeFetch(status, { ...rest, results: results.slice(-1) });
      render(<RunDetailPage />);
      await screen.findByRole("heading", { name: "Domains" });
      expect(screen.queryByRole("tab")).toBeNull();
    },
  );

  // The tab hid the static findings of a failed domain until the run ended.
  it.each(["REFINING", "RECONCILING"])(
    "a failed domain of a %s run links to its page, where its findings are listed",
    async (status) => {
      const { results, ...rest } = runWithGaps();
      global.fetch = makeFetch(status, { ...rest, results: results.slice(-1) });

      render(<RunDetailPage />);
      await screen.findByRole("heading", { name: "Domains" });

      const row = within(tableRow("DEVOPS"));
      expect(row.getByText(FAILURE)).toBeInTheDocument();
      expect(row.getByRole("link", { name: "DevOps" })).toHaveAttribute(
        "href",
        "/projects/project-1/runs/2026-11-23/domains/devops",
      );
      expect(screen.queryByRole("tab")).toBeNull();
    },
  );

  // The page picked the failed domain while it was the only one with a result.
  it("opens the tabs on an audited domain when the first result of the run is a failure", async () => {
    const { results, ...rest } = runWithGaps();
    let respond = makeFetch("RUNNING", { ...rest, results: results.slice(-1) });
    global.fetch = ((input) => respond(input)) as typeof fetch;
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      render(<RunDetailPage />);
      await screen.findByText("Live stream");

      respond = makeFetch("REFINING", { ...rest, results: [...results].reverse() });
      await vi.advanceTimersByTimeAsync(5_000);
      await screen.findByRole("heading", { name: "Domains" });

      expect(screen.getByRole("tab", { name: /^Findings/ })).toBeInTheDocument();
      expect(within(tableRow("DEVOPS")).getByRole("link", { name: "DevOps" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
