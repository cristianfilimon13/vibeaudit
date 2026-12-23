import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainHistoryEntry } from "@/lib/audit/domain-match/compare-types";

// [Bug] Compare audits stays clickable with fewer than two completed runs.
// The domain page linked to the compare picker even when the project had one
// completed audit. This file does not mock Button: the test reads aria-disabled.

const mockUseParams = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useSearchParams: () => new URLSearchParams(),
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

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

const domainCompareHref = "/projects/project-1/runs/2026-11-24/domains/accessibility/compare";
const liveResult: DomainHistoryEntry = {
  resultId: "result-1",
  createdAt: "2026-11-28T00:00:00.000Z",
  supersededAt: null,
  grade: "B",
  score: 85,
  visibleFindingCount: 1,
  matchState: null,
  certified: true,
};
const olderResult: DomainHistoryEntry = {
  ...liveResult,
  resultId: "result-older",
  createdAt: "2026-11-24T00:00:00.000Z",
  supersededAt: liveResult.createdAt,
  matchState: "COMPLETED",
};
const movedFinding = {
  id: "finding-1",
  severity: "HIGH",
  status: "ACCEPTED_RISK",
  title: "Current contrast finding",
  source: "LLM",
  markMovedFrom: {
    id: "finding-older",
    title: "Earlier contrast finding",
    status: "ACCEPTED_RISK",
    resultCreatedAt: olderResult.createdAt,
  },
};

function historyResponse(history: DomainHistoryEntry[] = []) {
  return Response.json({ live: liveResult, history });
}

// `/api/runs/[id]` counts only the project's COMPLETED runs in
// `project._count.auditRuns`.
function serveRun(
  completedRunCount: number,
  options: {
    history?: (domain: string) => Response | Promise<Response>;
    findings?: (typeof movedFinding)[];
    auditStatus?: () => { status: string; domain?: string };
  } = {}
) {
  const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const historyDomain = /\/domains\/([^/]+)\/history$/.exec(url)?.[1];
    if (historyDomain) {
      return Promise.resolve(options.history?.(historyDomain) ?? historyResponse());
    }
    if (url.includes("/audit-one")) {
      if (init?.method === "POST") return Promise.resolve(Response.json({}, { status: 202 }));
      return Promise.resolve(Response.json(options.auditStatus?.() ?? { status: "idle" }));
    }
    if (url.includes("/findings")) {
      return Promise.resolve(Response.json({ data: options.findings ?? [] }));
    }
    return Promise.resolve(
      Response.json({
        id: "run-1",
        status: "COMPLETED",
        createdAt: "2026-11-24T00:00:00.000Z",
        completedAt: "2026-11-28T00:00:00.000Z",
        project: {
          id: "project-1",
          name: "Project 1",
          repoType: "filesystem",
          repoPath: "/tmp/repo",
          branch: "main",
          _count: { auditRuns: completedRunCount },
        },
        results: [
          {
            id: "result-1",
            grade: "B",
            score: 85,
            markdownRaw: "# Report",
            durationMs: 1000,
            auditPrompt: { domain: "ACCESSIBILITY", name: "Accessibility" },
            severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
            hiddenCount: 0,
          },
          {
            id: "result-2",
            grade: "B",
            score: 85,
            durationMs: 1000,
            auditPrompt: { domain: "SECURITY", name: "Security" },
            severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
          },
        ],
      })
    );
  });
  global.fetch = fetchMock as typeof fetch;
  return fetchMock;
}

function compareLinks(): HTMLElement[] {
  return screen
    .queryAllByRole("link")
    .filter((link) => link.getAttribute("href") === "/projects/project-1/compare");
}

describe("domain page Compare audits", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-24", domain: "accessibility" });
  });

  it("is disabled and says why when the project has one completed audit", async () => {
    serveRun(1);
    render(<DomainDetailPage />);

    const button = await screen.findByRole("button", { name: "Compare audits" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(
      expect.stringContaining("Compare needs two completed audits.")
    );
    expect(compareLinks()).toEqual([]);
  });

  it("links to the compare picker when the project has two completed audits and no domain history", async () => {
    serveRun(2);
    render(<DomainDetailPage />);

    const link = await screen.findByRole("link", { name: "Compare audits" });
    expect(link).toHaveAttribute("href", "/projects/project-1/compare");
  });

  it("prefers the domain comparison with one completed audit and displays the moved mark source", async () => {
    serveRun(1, { history: () => historyResponse([olderResult]), findings: [movedFinding] });
    render(<DomainDetailPage />);

    const link = await screen.findByRole("link", { name: "Compare audits" });
    expect(link).toHaveAttribute("href", domainCompareHref);
    const date = screen.getByText("24 Nov 2026", { selector: "time" });
    expect(date).toHaveAttribute("datetime", olderResult.createdAt);
    fireEvent.click(screen.getByRole("button", { name: /Current contrast finding/i }));
    expect(screen.getByText("Earlier contrast finding", { selector: "p" })).toBeVisible();
  });

  it.each([
    ["returns 404", () => new Response(null, { status: 404 })],
    ["returns a server error", () => new Response(null, { status: 500 })],
    ["rejects", () => Promise.reject(new Error("Connection lost"))],
  ])("keeps the compare picker when history %s", async (_case, history) => {
    const fetchMock = serveRun(2, { history });
    render(<DomainDetailPage />);

    const link = await screen.findByRole("link", { name: "Compare audits" });
    expect(link).toHaveAttribute("href", "/projects/project-1/compare");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/ACCESSIBILITY/history"))).toBe(true);
  });

  it("reloads history after a scoped re-audit completes", async () => {
    vi.useFakeTimers();
    try {
      let auditStatus = "idle";
      const history = vi.fn(() => historyResponse());
      serveRun(1, { history, auditStatus: () => ({ status: auditStatus, domain: "ACCESSIBILITY" }) });
      const { unmount } = render(<DomainDetailPage />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByRole("button", { name: "Compare audits" })).toHaveAttribute("aria-disabled", "true");

      auditStatus = "auditing";
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Re-audit domain" }));
      });
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText("Auditing Accessibility…")).toBeInTheDocument();

      auditStatus = "idle";
      history.mockImplementation(() => historyResponse([olderResult]));
      await act(() => vi.advanceTimersByTimeAsync(3_000));

      expect(history).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("link", { name: "Compare audits" })).toHaveAttribute("href", domainCompareHref);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores pending history from a domain the user navigated away from", async () => {
    let resolveOldHistory!: (response: Response) => void;
    const oldHistory = new Promise<Response>((resolve) => { resolveOldHistory = resolve; });
    const history = vi.fn((domain: string) => domain === "ACCESSIBILITY" ? oldHistory : historyResponse());
    serveRun(1, { history });
    const { rerender } = render(<DomainDetailPage />);
    await waitFor(() => expect(history).toHaveBeenCalledWith("ACCESSIBILITY"));

    mockUseParams.mockReturnValue({ runSlug: "2026-11-24", domain: "security" });
    rerender(<DomainDetailPage />);
    await waitFor(() => expect(history).toHaveBeenCalledWith("SECURITY"));
    await act(async () => { resolveOldHistory(historyResponse([olderResult])); });

    expect(screen.getByRole("heading", { name: "Security" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compare audits" })).toHaveAttribute("aria-disabled", "true");
  });
});
