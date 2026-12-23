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

describe("run detail hidden counter", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23" });
    global.fetch = vi.fn().mockImplementation((input: string | URL) => {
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
            eligible: {
              markAllAsResolved: 0,
              recheckResolved: 0,
            },
          }),
        });
      }
      if (url.includes("/api/runs/run-1/findings")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: [] }),
        });
      }

      return Promise.resolve({
        ok: true,
        json: async () => ({
          id: "run-1",
          status: "COMPLETED",
          retryCount: 0,
          engine: "claude_sdk",
          overallGrade: "B",
          errorMessage: null,
          createdAt: "2026-05-23T00:00:00.000Z",
          startedAt: "2026-05-23T00:00:00.000Z",
          completedAt: "2026-05-23T00:10:00.000Z",
          currentPhase: null,
          isSuperAdmin: false,
          costSummary: {
            actualCostUsd: 0.97,
            actualCostMode: "ledger",
            estimatedCostUsd: null,
            estimatedCostLowUsd: null,
            estimatedCostHighUsd: null,
            estimatedTokens: null,
            estimateBasis: null,
            totalTokens: 120_000,
            durationMs: 1000,
            domainCount: 1,
            engine: "claude_sdk",
          },
          refinementRun: {
            status: "COMPLETED",
            findingsInput: 8,
            findingsVisible: 5,
            findingsHidden: 3,
          },
          project: { id: "project-1", name: "Project 1", _count: { auditRuns: 1 } },
          results: [
            {
              id: "result-1",
              grade: "B",
              score: 84,
              markdownRaw: "# Refined report",
              tokensUsed: 100,
              durationMs: 1000,
              auditPrompt: { domain: "SECURITY", name: "Security" },
              _count: { findings: 5 },
              severityCounts: { CRITICAL: 0, HIGH: 2, MEDIUM: 1, LOW: 2, INFO: 0 },
              sourceCounts: { LLM: 5, STATIC_ANALYZER: 0 },
              hiddenCount: 3,
            },
          ],
          staticAnalyzerRuns: [],
        }),
      });
    }) as unknown as typeof fetch;
  });

  it("shows the run-level hidden counter for completed runs", async () => {
    render(<RunDetailPage />);

    await waitFor(() => {
      expect(
        screen.getByText("3 findings hidden by quality review")
      ).toBeInTheDocument();
    });
  });
});
