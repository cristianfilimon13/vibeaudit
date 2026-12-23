import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// [Bug] domain page shows no findings when the findings fetch fails:
// a failed GET /api/runs/[id]/findings rendered "0 findings" and an empty
// list, so a server error read as "the findings are gone".

const mockUseParams = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound");
  },
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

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
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/redesign/primitives/grade-pill", () => ({ GradePill: () => <div /> }));
vi.mock("@/components/redesign/primitives/finding-row", () => ({
  FindingRow: ({ finding }: { finding: { id: string; title: string } }) => (
    <div data-testid="finding-row">{finding.title}</div>
  ),
}));
vi.mock("@/components/redesign/primitives/section", () => ({
  Section: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

const runBody = {
  id: "run-1",
  status: "COMPLETED",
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
      grade: "D",
      score: 55,
      durationMs: 1000,
      auditPrompt: { domain: "ACCESSIBILITY", name: "Accessibility" },
      severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
    },
  ],
};

const findingsBody = {
  data: [
    {
      id: "finding-1",
      severity: "HIGH",
      status: "OPEN",
      title: "Icon button has no accessible name",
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
};

type FindingsReply = "fail" | "reject" | "ok";

function mockFetch(replies: FindingsReply[]) {
  const queue = [...replies];
  global.fetch = vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.includes("/findings")) {
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      if (reply === "reject") return Promise.reject(new TypeError("Failed to fetch"));
      if (reply === "fail") {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({ error: "Internal server error" }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => findingsBody });
    }
    if (url.includes("/history")) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ history: [] }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => runBody });
  }) as unknown as typeof fetch;
}

function findingsFetchCount(): number {
  const calls = (global.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls;
  return calls.filter((call) => String(call[0]).includes("/findings")).length;
}

describe("domain detail — findings fail to load", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23", domain: "accessibility" });
  });

  it("shows a load error, not an empty list, when the findings request fails", async () => {
    mockFetch(["fail"]);
    render(<DomainDetailPage />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/couldn't load the findings/i);
    expect(screen.queryByText("No findings match this filter.")).not.toBeInTheDocument();
    // The header must not claim the domain has 0 findings.
    const header = screen.getByText(/findings/, { selector: "p" });
    expect(header).toHaveTextContent(/--\s*findings/);
    expect(header).not.toHaveTextContent(/\b0\s*findings/);
  });

  it("shows the same load error when the request does not reach the server", async () => {
    mockFetch(["reject"]);
    render(<DomainDetailPage />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/couldn't load the findings/i);
    expect(screen.queryByText("No findings match this filter.")).not.toBeInTheDocument();
  });

  // Review round 1 (race): two retries overlap. The older one fails after the
  // newer one loaded the findings; the stale failure must not hide them.
  it.each(["fail", "reject"] as const)(
    "ignores an older retry that ends in %s after a newer retry succeeded",
    async (staleReply) => {
      let settleStale: () => void = () => {};
      const stale = new Promise<void>((resolve) => {
        settleStale = resolve;
      });
      let findingsCalls = 0;
      global.fetch = vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.includes("/findings")) {
          findingsCalls += 1;
          if (findingsCalls === 1) {
            return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
          }
          if (findingsCalls === 2) {
            return stale.then(() =>
              staleReply === "reject"
                ? Promise.reject(new TypeError("Failed to fetch"))
                : { ok: false, status: 500, json: async () => ({}) }
            );
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => findingsBody });
        }
        if (url.includes("/history")) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ history: [] }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => runBody });
      }) as unknown as typeof fetch;

      render(<DomainDetailPage />);
      await screen.findByRole("alert");

      // First retry: stays pending. Second retry: succeeds.
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
      await screen.findByTestId("finding-row");

      // The first retry now fails, after the newer one loaded the findings.
      await act(async () => {
        settleStale();
        await stale;
      });

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByTestId("finding-row")).toHaveTextContent(
        "Icon button has no accessible name"
      );
    }
  );

  it("loads the findings again on retry and drops the error", async () => {
    mockFetch(["fail", "ok"]);
    render(<DomainDetailPage />);

    await screen.findByRole("alert");
    const before = findingsFetchCount();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));

    expect(await screen.findByTestId("finding-row")).toHaveTextContent(
      "Icon button has no accessible name"
    );
    expect(findingsFetchCount()).toBe(before + 1);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});
