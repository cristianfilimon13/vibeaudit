import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

// Passthrough Button so the retry CTA's onClick/disabled actually work.
// Drop `asChild` so it doesn't leak onto the DOM node.
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    asChild,
    ...props
  }: {
    children: React.ReactNode;
    asChild?: boolean;
  }) => {
    void asChild;
    return <button {...props}>{children}</button>;
  },
}));
vi.mock("@/components/redesign/primitives/grade-pill", () => ({ GradePill: () => <div /> }));
vi.mock("@/components/redesign/primitives/severity-bar", () => ({ BigSeverityBar: () => <div /> }));
vi.mock("@/components/redesign/primitives/section", () => ({
  Section: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { toast } from "sonner";
import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

interface AuditOneBody {
  status: string;
  domain?: string;
  error?: string;
  runId?: string;
  startedAt?: number;
  failedAt?: number;
}

const SECURITY_RESULT = {
  id: "result-1",
  grade: "C",
  score: 75,
  durationMs: 1000,
  // Saved long before the re-audits below start.
  createdAt: "2026-05-23T00:00:00.000Z",
  auditPrompt: { domain: "SECURITY", name: "Security" },
  severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
};

/**
 * Mock fetch for the domain page. `auditOne` is the audit-one GET body (the
 * latest in the array repeats). `withResult` toggles whether the run carries a
 * SECURITY result — used to simulate the result landing after a success.
 */
function setupFetch(opts: {
  auditOne: AuditOneBody[];
  withResult?: () => boolean;
  auditOnePost?: Record<string, unknown>;
  /** The audit-one POST status. Default 202. */
  auditOnePostStatus?: number;
  /** The run endpoint answers only once this settles (a slow run fetch). */
  runReady?: Promise<void>;
  /** Called on every audit-one GET. */
  onAuditOneGet?: () => void;
  /** The SECURITY result's save time, read on every run fetch. */
  resultCreatedAt?: () => string;
}) {
  let i = 0;
  const fetchFn = vi.fn((input: string | URL, init?: { method?: string; body?: string }) => {
    const url = String(input);

    if (url.endsWith("/audit-one/dismiss") && init?.method === "POST") {
      return Promise.resolve({ ok: true, json: async () => ({ dismissed: true }) });
    }
    if (url.includes("/audit-one")) {
      if (init?.method === "POST") {
        const postBody = opts.auditOnePost ?? { status: "auditing", domain: "SECURITY" };
        const status = opts.auditOnePostStatus ?? 202;
        return Promise.resolve({ ok: status < 400, status, json: async () => postBody });
      }
      const body = opts.auditOne[Math.min(i, opts.auditOne.length - 1)];
      i += 1;
      opts.onAuditOneGet?.();
      return Promise.resolve({ ok: true, json: async () => body });
    }
    if (url.includes("/findings")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: [] }) });
    }
    // bare run endpoint
    const result = opts.resultCreatedAt
      ? { ...SECURITY_RESULT, createdAt: opts.resultCreatedAt() }
      : SECURITY_RESULT;
    const results = opts.withResult?.() ? [result] : [];
    return (opts.runReady ?? Promise.resolve()).then(() => ({
      ok: true,
      json: async () => ({
        id: "run-1",
        status: "COMPLETED",
        createdAt: "2026-05-23T00:00:00.000Z",
        project: { id: "project-1", name: "Project 1", repoType: "filesystem", repoPath: "/tmp/repo", branch: "main", _count: { auditRuns: 1 } },
        results,
        // The header reads its grade and score from here, never from the result.
        liveGrade: {
          domains: Object.fromEntries(
            results.map(({ id }) => [
              id,
              {
                grade: "C",
                score: 75,
                cleanupEffort: "S",
                counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
              },
            ])
          ),
        },
      }),
    }));
  });
  global.fetch = fetchFn as unknown as typeof fetch;
  return fetchFn;
}

beforeEach(() => {
  mockUseParams.mockReturnValue({ runSlug: "2026-05-23", domain: "security" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("domain detail — audit state", () => {
  it("shows the running state when audit-one is auditing this domain (no black screen)", async () => {
    setupFetch({ auditOne: [{ status: "auditing", domain: "SECURITY" }] });
    render(<DomainDetailPage />);

    await waitFor(() => {
      expect(screen.getByText("Auditing Security…")).toBeInTheDocument();
    });
  });

  it("shows the empty state with a re-audit CTA when nothing is running and there is no result", async () => {
    const fetchFn = setupFetch({ auditOne: [{ status: "idle" }] });
    render(<DomainDetailPage />);

    await waitFor(() => {
      expect(screen.getByText(/hasn't been audited in this run/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /re-audit domain/i }));

    await waitFor(() => {
      expect(fetchFn).toHaveBeenCalledWith(
        "/api/projects/project-1/audit-one",
        expect.objectContaining({ method: "POST" })
      );
    });
  });

  // The report on screen can be an older run: the request names it.
  it("re-audits the run on screen", async () => {
    const fetchFn = setupFetch({ auditOne: [{ status: "idle" }], withResult: () => true });
    render(<DomainDetailPage />);

    fireEvent.click(await screen.findByRole("button", { name: /re-audit domain/i }));

    await waitFor(() => {
      const post = fetchFn.mock.calls.find(([, init]) => init?.method === "POST");
      expect(JSON.parse(post?.[1]?.body ?? "{}")).toEqual({ domain: "SECURITY", runId: "run-1" });
    });
  });

  // Not every 409 is a running audit: a run that never completed is refused too.
  it("shows the server's reason when the re-audit is refused", async () => {
    setupFetch({
      auditOne: [{ status: "idle" }],
      auditOnePostStatus: 409,
      auditOnePost: { error: "This run is not complete." },
    });
    vi.mocked(toast.error).mockClear();
    render(<DomainDetailPage />);

    fireEvent.click(await screen.findByRole("button", { name: /re-audit domain/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("This run is not complete.");
    });
  });

  // A git source is re-audited at its last commit. The server says
  // so; the page shows it.
  it.each([
    ["shows the server's last-commit notice", "Re-audited at the last commit.", 1],
    ["shows no notice when the server sends none", undefined, 0],
  ])("%s after starting a re-audit", async (_case, notice, infoCalls) => {
    setupFetch({
      auditOne: [{ status: "idle" }],
      auditOnePost: { status: "auditing", domain: "SECURITY", ...(notice ? { notice } : {}) },
    });
    vi.mocked(toast.info).mockClear();
    render(<DomainDetailPage />);

    await waitFor(() => {
      expect(screen.getByText(/hasn't been audited in this run/i)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /re-audit domain/i }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith("Domain audit started");
    });
    expect(toast.info).toHaveBeenCalledTimes(infoCalls);
    if (notice) expect(toast.info).toHaveBeenCalledWith(notice);
  });

  it("shows the failed state with the real error message", async () => {
    setupFetch({
      auditOne: [
        { status: "failed", domain: "SECURITY", error: "Insufficient credits: add funds." },
        { status: "idle" },
      ],
    });
    render(<DomainDetailPage />);

    await waitFor(() => {
      expect(screen.getByText(/Audit failed for Security/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/Insufficient credits: add funds\./i)).toBeInTheDocument();
  });

  // The bug: a re-audit that failed while nobody watched left no trace, and
  // the page showed the old result as if nothing had happened.
  it("keeps the previous result and shows why the re-audit of this run failed", async () => {
    setupFetch({
      auditOne: [
        {
          status: "failed",
          domain: "SECURITY",
          runId: "run-1",
          error: "Claude CLI reported an error: Autocompact is thrashing",
          startedAt: new Date(2026, 11, 1, 14, 37, 56).getTime(),
          failedAt: new Date(2026, 11, 1, 14, 44, 26).getTime(),
        },
      ],
      withResult: () => true,
    });
    render(<DomainDetailPage />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Re-audit failed");
    expect(alert).toHaveTextContent("Autocompact is thrashing");
    expect(alert).toHaveTextContent("The findings below come from the earlier audit of this domain.");
    expect(screen.queryByText(/Audit failed for Security/i)).not.toBeInTheDocument();
    // The previous result stays on screen: its score is in the results header.
    expect(screen.getByText("75/100")).toBeInTheDocument();
  });

  // runDomain saves the new result, then refinement or scoring fails. The page
  // loaded the older result before the re-audit; it reloads on the failure and
  // says the findings come from this re-audit.
  it("says the re-audit saved the findings when it failed after saving them", async () => {
    const startedAt = new Date(2026, 11, 1, 14, 0).getTime();
    let polls = 0;
    setupFetch({
      auditOne: [
        { status: "auditing", domain: "SECURITY", startedAt },
        {
          status: "failed",
          domain: "SECURITY",
          runId: "run-1",
          error: "Refinement failed",
          startedAt,
          failedAt: startedAt + 30 * 60_000,
        },
      ],
      withResult: () => true,
      onAuditOneGet: () => {
        polls += 1;
      },
      // The re-audit's result is saved by the time audit-one reports the failure.
      resultCreatedAt: () =>
        polls >= 2
          ? new Date(startedAt + 20 * 60_000).toISOString()
          : "2026-05-23T00:00:00.000Z",
    });
    render(<DomainDetailPage />);

    const alert = await screen.findByRole("alert", {}, { timeout: 8000 });
    await waitFor(() =>
      expect(alert).toHaveTextContent("The re-audit saved the findings below before it failed.")
    );
    expect(alert).not.toHaveTextContent("earlier audit");
  }, 10000);

  // The first audit-one poll can answer before the run loads. The page must
  // still know its run, or another run's failure latches onto this page.
  it("ignores another run's failure when audit-one answers before the run loads", async () => {
    let releaseRun: () => void = () => {};
    const runReady = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    setupFetch({
      auditOne: [
        {
          status: "failed",
          domain: "SECURITY",
          runId: "run-other",
          error: "Autocompact is thrashing",
          startedAt: 1_000,
          failedAt: 5_000,
        },
      ],
      withResult: () => true,
      runReady,
      onAuditOneGet: () => setTimeout(releaseRun, 0),
    });
    render(<DomainDetailPage />);

    expect(await screen.findByText("75/100")).toBeInTheDocument();
    expect(screen.queryByText(/Re-audit failed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Autocompact is thrashing/)).not.toBeInTheDocument();
  });

  it("drops the banner once the user dismisses the failure", async () => {
    const fetchFn = setupFetch({
      auditOne: [
        {
          status: "failed",
          domain: "SECURITY",
          runId: "run-1",
          error: "Autocompact is thrashing",
          startedAt: 1_000,
          failedAt: 5_000,
        },
      ],
      withResult: () => true,
    });
    render(<DomainDetailPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));

    await waitFor(() => {
      expect(screen.queryByText(/Re-audit failed/)).not.toBeInTheDocument();
    });
    expect(fetchFn).toHaveBeenCalledWith("/api/projects/project-1/audit-one/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ startedAt: 1_000 }),
    });
  });

  it("transitions from running to results once the audit completes", async () => {
    let resultLanded = false;
    setupFetch({
      auditOne: [
        { status: "auditing", domain: "SECURITY" },
        { status: "idle" },
      ],
      // The fresh result appears only after the success triggers a run re-fetch.
      withResult: () => resultLanded,
    });

    render(<DomainDetailPage />);

    await waitFor(() => {
      expect(screen.getByText("Auditing Security…")).toBeInTheDocument();
    });

    // Audit finishes → onComplete re-fetches the run, now carrying the result.
    resultLanded = true;

    await waitFor(
      () => {
        expect(screen.queryByText("Auditing Security…")).not.toBeInTheDocument();
        // "click any row to inspect →" is unique to the results body.
        expect(screen.getByText(/click any row to inspect/i)).toBeInTheDocument();
      },
      { timeout: 8000 }
    );
  }, 10000);
});
