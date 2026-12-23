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

/** Count fetches of the bare run endpoint — i.e. how many times fetchRun() ran. */
function runDetailFetchCount(): number {
  const calls = (global.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls;
  return calls.filter((c) => /\/api\/runs\/run-1$/.test(String(c[0]))).length;
}

describe("domain detail — live grade refresh", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23", domain: "security" });
    global.fetch = vi.fn().mockImplementation((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/findings/finding-1")) {
        return Promise.resolve({ ok: true, json: async () => ({ id: "finding-1", status: "RESOLVED" }) });
      }
      if (url.includes("/rescan")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ results: [{ findingId: "finding-1", verdict: "FIXED" }] }),
        });
      }
      if (url.includes("/findings")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [
              {
                id: "finding-1",
                severity: "MEDIUM",
                status: "OPEN",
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
  });

  it("re-fetches the run (live grade) after a re-check, not just the findings", async () => {
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: "Mock recheck" });
    await waitFor(() => expect(runDetailFetchCount()).toBe(1)); // initial load

    fireEvent.click(screen.getByRole("button", { name: "Mock recheck" }));

    // The header grade comes from run.liveGrade — recheck must refresh the run too.
    await waitFor(() => expect(runDetailFetchCount()).toBe(2));
  });

  // A git source is re-checked at its last commit; a not-fixed
  // verdict comes with the server's notice, so the user knows why.
  it.each([
    ["STILL_PRESENT", true],
    ["FIXED", false],
  ])("after a %s re-check on a git source, shows the notice: %s", async (verdict, shown) => {
    const notice = "The re-check read the last commit. Uncommitted changes are not included.";
    const base = global.fetch;
    global.fetch = vi.fn((input: string | URL, init?: RequestInit) =>
      String(input).includes("/rescan")
        ? Promise.resolve({
            ok: true,
            json: async () => ({ results: [{ findingId: "finding-1", verdict }], notice }),
          })
        : base(input, init)
    ) as unknown as typeof fetch;
    vi.mocked(toast.info).mockClear();
    vi.mocked(toast.success).mockClear();
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: "Mock recheck" });

    fireEvent.click(screen.getByRole("button", { name: "Mock recheck" }));

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    if (shown) expect(toast.info).toHaveBeenCalledWith(notice);
    else expect(toast.info).not.toHaveBeenCalled();
  });

  it("re-fetches the run after marking a finding resolved", async () => {
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: "Mock mark resolved" });
    await waitFor(() => expect(runDetailFetchCount()).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "Mock mark resolved" }));

    await waitFor(() => expect(runDetailFetchCount()).toBe(2));
  });

  it("re-fetches the run after linking a finding to an accepted risk", async () => {
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: "Mock accept risk" });
    await waitFor(() => expect(runDetailFetchCount()).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "Mock accept risk" }));

    await waitFor(() => expect(runDetailFetchCount()).toBe(2));
  });
});
