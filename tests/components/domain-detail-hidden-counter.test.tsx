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

vi.mock("@/components/ui/button", () => ({ Button: ({ children }: { children: React.ReactNode }) => <button>{children}</button> }));
vi.mock("@/components/redesign/primitives/grade-pill", () => ({ GradePill: () => <div /> }));
vi.mock("@/components/redesign/primitives/severity-bar", () => ({ BigSeverityBar: () => <div /> }));
vi.mock("@/components/redesign/primitives/finding-row", () => ({
  FindingRow: ({
    finding,
    onMarkResolved,
    onRecheck,
  }: {
    finding: { id: string };
    onMarkResolved?: (id: string) => void;
    onRecheck?: (id: string) => void;
  }) => (
    <div>
      <button type="button" onClick={() => onMarkResolved?.(finding.id)}>
        Mock mark resolved
      </button>
      <button type="button" onClick={() => onRecheck?.(finding.id)}>
        Mock recheck
      </button>
    </div>
  ),
}));
vi.mock("@/components/redesign/primitives/section", () => ({ Section: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { toast } from "sonner";
import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

describe("domain detail hidden counter", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({
      runSlug: "2026-05-23",
      domain: "security",
    });
    global.fetch = vi.fn().mockImplementation((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/findings/finding-1")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ id: "finding-1", status: "RESOLVED" }),
        });
      }
      if (url.includes("/rescan")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            results: [{ findingId: "finding-1", verdict: "FIXED" }],
          }),
        });
      }
      if (url.includes("/findings")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [
              {
                id: "finding-1",
                severity: "HIGH",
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
          project: {
            id: "project-1",
            name: "Project 1",
            repoType: "filesystem",
            repoPath: "/tmp/repo",
            branch: "main",
            _count: { auditRuns: 1 },
          },
          results: [
            {
              id: "result-1",
              grade: "B",
              score: 85,
              markdownRaw: "# Report",
              durationMs: 1000,
              auditPrompt: { domain: "SECURITY", name: "Security" },
              severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
              hiddenCount: 2,
            },
          ],
        }),
      });
    }) as unknown as typeof fetch;
  });

  it("shows the domain-level hidden counter", async () => {
    render(<DomainDetailPage />);

    await waitFor(() => {
      expect(
        screen.getByText("2 findings hidden by quality review")
      ).toBeInTheDocument();
    });
  });

  it("wires finding actions from the domain detail page", async () => {
    render(<DomainDetailPage />);

    await screen.findByRole("button", { name: "Mock mark resolved" });

    fireEvent.click(screen.getByRole("button", { name: "Mock mark resolved" }));
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/findings/finding-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ status: "RESOLVED" }),
        })
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Mock recheck" }));
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/runs/run-1/rescan",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ findingIds: ["finding-1"] }),
        })
      );
    });
  });

  it("toasts a failed re-check as an error with the cause, not as a verdict", async () => {
    const reasoning = "Automated re-verification failed. Cause: no result after 6 turn(s)";
    const baseFetch = global.fetch;
    global.fetch = vi.fn().mockImplementation((input: string | URL) =>
      String(input).includes("/rescan")
        ? Promise.resolve({
            ok: true,
            json: async () => ({
              results: [{ findingId: "finding-1", verdict: "STILL_PRESENT", reasoning, failed: true }],
              notice: "The re-check read the last commit. Uncommitted changes are not included.",
            }),
          })
        : baseFetch(input)
    ) as unknown as typeof fetch;
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.info).mockClear();

    render(<DomainDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Mock recheck" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Re-check failed. The finding keeps its status.",
        expect.objectContaining({ description: reasoning })
      )
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  // A11y M-09: the selected severity filter showed by colour alone.
  it("exposes the selected severity filter as aria-pressed", async () => {
    render(<DomainDetailPage />);

    const all = await screen.findByRole("button", { name: /^All \(/ });
    const high = screen.getByRole("button", { name: /^High \(/ });
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(high).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(high);
    expect(high).toHaveAttribute("aria-pressed", "true");
    expect(all).toHaveAttribute("aria-pressed", "false");
  });
});
