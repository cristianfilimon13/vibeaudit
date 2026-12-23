import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    resolveRunSlug: () => "2026-05-23",
  }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}));
vi.mock("@/components/redesign/primitives/grade-pill", () => ({ GradePill: () => <div /> }));
vi.mock("@/components/redesign/primitives/severity-bar", () => ({ BigSeverityBar: () => <div /> }));
vi.mock("@/components/redesign/primitives/finding-row", () => ({
  FindingRow: ({
    finding,
    onMarkResolved,
    onRecheck,
    onAcceptRisk,
  }: {
    finding: { id: string };
    onMarkResolved?: (id: string) => void;
    onRecheck?: (id: string) => void;
    onAcceptRisk?: (id: string) => void;
  }) => (
    <div>
      <button type="button" onClick={() => onMarkResolved?.(finding.id)}>
        Mock mark resolved
      </button>
      <button type="button" onClick={() => onRecheck?.(finding.id)}>
        Mock recheck
      </button>
      <button type="button" onClick={() => onAcceptRisk?.(finding.id)}>
        Mock accept risk
      </button>
    </div>
  ),
}));
vi.mock("@/components/redesign/primitives/section", () => ({
  Section: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
// The accept-risk modal calls onSuccess as soon as it mounts in open state, so we
// can assert the page's post-success refresh without driving the real dialog.
vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: ({
    open,
    onSuccess,
  }: {
    open: boolean;
    onSuccess: () => void;
  }) => {
    if (open) onSuccess();
    return null;
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { toast } from "sonner";
import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

/** The label of the tier group that holds the finding's row. */
function tierLabelOf(id: string): string | null | undefined {
  return document.getElementById(`finding-${id}`)?.parentElement?.firstElementChild?.textContent;
}

/** Count fetches of the bare run endpoint — i.e. how many times fetchRun() ran. */
function runDetailFetchCount(): number {
  const calls = (global.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls;
  return calls.filter((c) => /\/api\/runs\/run-1$/.test(String(c[0]))).length;
}

// The user changes the finding while the check runs: the server keeps that
// change and skips the verdict, so the verdict must not be announced.
describe("domain detail — a re-check verdict the server skipped", () => {
  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.info).mockClear();
    vi.mocked(toast.error).mockClear();
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23", domain: "security" });
  });

  // The user accepts the risk while the check runs: every findings request
  // after the re-check returns that status.
  const serve = (rescan: Record<string, unknown>) => {
    let rechecked = false;
    global.fetch = vi.fn().mockImplementation((input: string | URL) => {
      const url = String(input);
      if (url.includes("/rescan")) {
        rechecked = true;
        return Promise.resolve({ ok: true, json: async () => rescan });
      }
      if (url.includes("/findings")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [
              {
                id: "finding-1",
                severity: "MEDIUM",
                status: rechecked ? "ACCEPTED_RISK" : "OPEN",
                title: "Visible finding",
                description: "Description",
                filePath: null,
                lineNumber: null,
                codeSnippet: null,
                suggestion: null,
                findingRef: null,
                source: "LLM",
                analyzerRun: null,
              },
            ],
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          id: "run-1",
          createdAt: "2026-05-23T00:00:00.000Z",
          project: { id: "project-1", name: "Project 1", repoType: "filesystem", repoPath: "/tmp/repo", branch: "main", _count: { auditRuns: 1 } },
          results: [
            {
              id: "result-1",
              grade: "C",
              score: 75,
              durationMs: 1000,
              auditPrompt: { domain: "SECURITY", name: "Security" },
              severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 1, LOW: 0, INFO: 0 },
            },
          ],
        }),
      });
    }) as unknown as typeof fetch;
  };

  it.each(["FIXED", "STILL_PRESENT"])(
    "says the finding changed and refreshes it (%s)",
    async (verdict) => {
      serve({
        skipped: 1,
        results: [{ findingId: "finding-1", verdict, failed: false }],
        notice: "The re-check read the last commit. Uncommitted changes are not included.",
      });
      render(<DomainDetailPage />);
      await screen.findByRole("button", { name: "Mock recheck" });
      await waitFor(() => expect(runDetailFetchCount()).toBe(1));
      expect(tierLabelOf("finding-1")).toBe("Active");

      fireEvent.click(screen.getByRole("button", { name: "Mock recheck" }));

      await waitFor(() => expect(runDetailFetchCount()).toBe(2));
      await waitFor(() => expect(tierLabelOf("finding-1")).toBe("Accepted risk"));
      expect(toast.info).toHaveBeenCalledTimes(1);
      expect(toast.info).toHaveBeenCalledWith(
        "This finding changed during the re-check, so the verdict was not applied."
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    }
  );

  // The check failed, then the server could not save the failure because the
  // finding changed: the failure is what the user must see.
  it("shows the failure of a failed check whose record was skipped", async () => {
    const reasoning = "Automated re-verification failed. The details are in the server log.";
    serve({
      skipped: 1,
      results: [
        { findingId: "finding-1", verdict: "STILL_PRESENT", confidence: "LOW", reasoning, failed: true },
      ],
    });
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: "Mock recheck" });
    await waitFor(() => expect(runDetailFetchCount()).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "Mock recheck" }));

    await waitFor(() => expect(runDetailFetchCount()).toBe(2));
    await waitFor(() => expect(tierLabelOf("finding-1")).toBe("Accepted risk"));
    expect(toast.error).toHaveBeenCalledWith(
      "Re-check failed. The finding keeps its status.",
      expect.objectContaining({ description: reasoning })
    );
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
