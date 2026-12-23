import { render, screen } from "@testing-library/react";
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
    resolveRunSlug: () => "2026-11-25",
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

// [Bug] Project page hides the first running audit. While a project has no
// completed audit, /projects/<slug> replaces itself with the in-flight run's
// page. A ← to /projects/<slug> would land right back here and look dead, so
// it goes to the project list instead.
function makeFetch(completedRunCount: number, status = "RUNNING") {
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
        status,
        retryCount: 0,
        engine: "claude_cli",
        overallGrade: null,
        errorMessage: null,
        createdAt: "2026-11-25T00:00:00.000Z",
        startedAt: "2026-11-25T00:01:00.000Z",
        completedAt: null,
        currentPhase: null,
        isSuperAdmin: false,
        expectedDomainCount: 16,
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
        project: { id: "project-1", name: "Project 1", _count: { auditRuns: completedRunCount } },
        results: [],
        staticAnalyzerRuns: [],
      }),
    }) as unknown as Response;
  }) as unknown as typeof fetch;
}

function linksTo(href: string): HTMLElement[] {
  return screen.queryAllByRole("link").filter((link) => link.getAttribute("href") === href);
}

describe("run page back link", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-25" });
  });

  it("goes to the project list while the first audit is in flight", async () => {
    global.fetch = makeFetch(0);

    render(<RunDetailPage />);

    // Only the hero ←: the floating "Back to projects" bar is gone.
    const backs = await screen.findAllByRole("link", { name: "Back to projects" });
    expect(backs.map((link) => link.getAttribute("href"))).toEqual(["/projects"]);
    // /projects/<slug> would redirect straight back to this run.
    expect(linksTo("/projects/project-1")).toEqual([]);
  });

  it("goes to the project dashboard once the project has a completed audit", async () => {
    global.fetch = makeFetch(1);

    render(<RunDetailPage />);

    const back = await screen.findByRole("link", { name: "Back to project" });
    expect(back).toHaveAttribute("href", "/projects/project-1");
  });

  it("goes to the project dashboard when the first audit failed", async () => {
    // The project page redirects only to an in-flight run. A failed first run
    // leaves the dashboard in place, and the dashboard is where the retry is.
    global.fetch = makeFetch(0, "FAILED");

    render(<RunDetailPage />);

    const back = await screen.findByRole("link", { name: "Back to project" });
    expect(back).toHaveAttribute("href", "/projects/project-1");
  });
});
