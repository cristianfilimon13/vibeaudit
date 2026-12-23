import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// [Bug] Compare audits stays clickable with fewer than two completed runs.
// The run page hid "Compare audits" under two completed audits. It now shows
// the button disabled, with the reason, like the project and domain pages.

const mockUseParams = vi.hoisted(() => vi.fn());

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
    resolveRunSlug: () => "2026-11-24",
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

// `/api/runs/[id]` counts only the project's COMPLETED runs in
// `project._count.auditRuns`.
function serveRun(completedRunCount: number) {
  global.fetch = vi.fn().mockImplementation((input: string | URL) => {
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
        status: "COMPLETED",
        retryCount: 0,
        engine: "claude_cli",
        overallGrade: "B",
        errorMessage: null,
        createdAt: "2026-11-24T00:00:00.000Z",
        startedAt: "2026-11-24T00:01:00.000Z",
        completedAt: "2026-11-28T00:00:00.000Z",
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

describe("run page Compare audits", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-24" });
  });

  it("is disabled and says why when the project has one completed audit", async () => {
    serveRun(1);
    render(<RunDetailPage />);

    const button = await screen.findByRole("button", { name: "Compare audits" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(
      expect.stringContaining("Compare needs two completed audits.")
    );
  });

  it("links to the compare picker when the project has two completed audits", async () => {
    serveRun(2);
    render(<RunDetailPage />);

    const link = await screen.findByRole("link", { name: "Compare audits" });
    expect(link).toHaveAttribute("href", "/projects/project-1/compare");
  });
});
