import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

// The grade pill stays real: what it says is the point of these tests.
vi.mock("@/components/redesign/primitives/finding-row", () => ({
  FindingRow: ({ finding }: { finding: { title: string; scoreImpact: number | null } }) => (
    <div>
      <span>{finding.title}</span>
      {finding.scoreImpact !== null && <span>Score impact</span>}
    </div>
  ),
}));
vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import type { LiveGrade } from "@/lib/findings/live-grade";

type NotEvaluated = RunCoverage["notEvaluated"];
type LiveDomain = LiveGrade["domains"][string];

const REASON = "The engine stopped before the end of the audit.";
const NO_RESULT = "No result was recorded for this domain.";
const NO_COUNTS = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

function coverage(notEvaluated: NotEvaluated): RunCoverage {
  return {
    basis: "plan",
    planned: 3,
    evaluated: 3 - notEvaluated.length,
    notEvaluated,
    complete: notEvaluated.length === 0,
  };
}

const EVALUATED_RESULT = {
  id: "result-1",
  grade: "A" as string | null,
  score: 95 as number | null,
  domainFailed: false,
  failureReason: null as string | null,
  durationMs: 1000,
  createdAt: "2026-05-23T00:00:00.000Z",
  auditPrompt: { domain: "SECURITY", name: "Security" },
  summary: null as string | null,
  severityCounts: NO_COUNTS,
  hiddenCount: 0,
};

const FAILED_RESULT = {
  ...EVALUATED_RESULT,
  grade: null,
  score: null,
  domainFailed: true,
  failureReason: REASON as string | null,
};

function finding(overrides: { status?: string; source?: string; title?: string } = {}) {
  return {
    id: "finding-1",
    severity: "LOW",
    status: "FIXED",
    title: "Outdated base image",
    description: "Description",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    findingRef: null,
    source: "STATIC_ANALYZER",
    analyzerRun: null,
    markMovedFrom: null,
    ...overrides,
  };
}

function liveDomain(
  grade: LiveDomain["grade"],
  score: number | null,
  counts = NO_COUNTS
): LiveDomain {
  return { grade, score, cleanupEffort: grade === null ? null : "XS", counts };
}

/** Serves the page's requests. The run body follows `GET /api/runs/[id]`. */
function serve({
  status = "COMPLETED",
  notEvaluated,
  result,
  live,
  findings = [],
  auditOne = { status: "idle" },
}: {
  status?: string;
  notEvaluated: NotEvaluated;
  result?: typeof EVALUATED_RESULT | typeof FAILED_RESULT;
  live?: LiveDomain;
  findings?: ReturnType<typeof finding>[];
  auditOne?: Record<string, unknown>;
}) {
  const fetchFn = vi.fn((input: string | URL, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const reply = (body: unknown, code = 200) =>
      Promise.resolve({ ok: code < 400, status: code, json: async () => body });
    if (url.includes("/audit-one")) {
      if (init?.method === "POST") return reply({ status: "auditing", domain: "SECURITY" }, 202);
      return reply(auditOne);
    }
    if (url.includes("/history")) return reply({ history: [] });
    if (url.includes("/finding-labels")) return reply({ labels: {} });
    if (url.includes("/findings")) return reply({ data: findings });
    return reply({
      id: "run-1",
      status,
      createdAt: "2026-05-23T00:00:00.000Z",
      completedAt: null,
      project: {
        id: "project-1",
        name: "Project 1",
        repoType: "filesystem",
        repoPath: "/tmp/repo",
        branch: "main",
        _count: { auditRuns: 1 },
      },
      coverage: coverage(notEvaluated),
      expectedDomainCount: 3,
      baselineGrade: null,
      liveGrade: {
        overall: { grade: null, score: null, cleanupEffort: null, allClear: false },
        domains: result && live ? { [result.id]: live } : {},
      },
      results: result ? [result] : [],
    });
  });
  global.fetch = fetchFn as unknown as typeof fetch;
  return fetchFn;
}

/** The card with the domain title: the only place of its grade and score. */
async function header(): Promise<HTMLElement> {
  const title = await screen.findByRole("heading", { level: 1, name: "Security" });
  const card = title.closest("section");
  if (!card) throw new Error("no header card around the title");
  return card;
}

function expectNoGrade(card: HTMLElement) {
  expect(within(card).queryByRole("img", { name: /grade/i })).not.toBeInTheDocument();
  expect(card).not.toHaveTextContent(/score|\/100/i);
  expect(screen.queryByText("Score impact")).not.toBeInTheDocument();
}

beforeEach(() => {
  mockUseParams.mockReturnValue({ runSlug: "2026-05-23", domain: "security" });
});

describe("domain page — the audit of the domain failed", () => {
  const failed: NotEvaluated = [{ domain: "SECURITY", outcome: "FAILED" }];

  it("says why instead of a grade, and keeps a fixed static finding in its tier", async () => {
    serve({
      notEvaluated: failed,
      result: FAILED_RESULT,
      live: liveDomain(null, null),
      findings: [finding()],
    });
    render(<DomainDetailPage />);

    expect(await screen.findByText("Outdated base image")).toBeInTheDocument();
    const card = await header();
    expectNoGrade(card);
    expect(within(card).getByText("Not audited")).toBeInTheDocument();
    expect(within(card).getByText(REASON)).toBeInTheDocument();
    expect(screen.getByText("Resolved / Fixed")).toBeInTheDocument();
    expect(screen.getByText("Static analyzer")).toBeInTheDocument();
    expect(screen.queryByText("Nothing to fix here")).not.toBeInTheDocument();
    // Zeros in the severity mix would read as a clean result.
    expect(screen.queryByText(/Severity mix/)).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Re-audit domain" })).toBeEnabled();
  });

  // The run page links here while the run is still active: this is the only list.
  it("lists the findings that the domain kept before the run ends", async () => {
    serve({
      status: "REFINING",
      notEvaluated: failed,
      result: FAILED_RESULT,
      live: liveDomain(null, null, { ...NO_COUNTS, LOW: 1 }),
      findings: [finding({ status: "OPEN" })],
    });
    render(<DomainDetailPage />);

    expect(await screen.findByText("Outdated base image")).toBeInTheDocument();
    const card = await header();
    expectNoGrade(card);
    expect(within(card).getByText(REASON)).toBeInTheDocument();
    expect(screen.queryByText("Nothing to fix here")).not.toBeInTheDocument();
  });

  it("never shows a stored grade or score behind the null live grade", async () => {
    serve({
      notEvaluated: failed,
      result: { ...FAILED_RESULT, grade: "A", score: 95 },
      live: liveDomain(null, null),
      findings: [finding()],
    });
    render(<DomainDetailPage />);

    await screen.findByText("Outdated base image");
    const card = await header();
    expectNoGrade(card);
    expect(card).not.toHaveTextContent("95");
  });

  // The row can keep the summary of an earlier audit, which says how clean the domain is.
  it("shows no summary of the auditor", async () => {
    const summary = "The domain is in good shape.";
    serve({
      notEvaluated: failed,
      result: { ...FAILED_RESULT, summary },
      live: liveDomain(null, null),
      findings: [finding()],
    });
    const { unmount } = render(<DomainDetailPage />);
    await screen.findByText("Outdated base image");
    expect(screen.queryByText(summary)).toBeNull();

    unmount();
    serve({
      notEvaluated: [],
      result: { ...EVALUATED_RESULT, summary },
      live: liveDomain("A", 95),
      findings: [finding()],
    });
    render(<DomainDetailPage />);
    expect(await screen.findByText(summary)).toBeInTheDocument();
  });

  it("counts an open static finding, still without a grade", async () => {
    serve({
      notEvaluated: failed,
      result: FAILED_RESULT,
      live: liveDomain(null, null, { ...NO_COUNTS, LOW: 1 }),
      findings: [finding({ status: "OPEN" })],
    });
    render(<DomainDetailPage />);

    await screen.findByText("Outdated base image");
    expectNoGrade(await header());
    expect(screen.getByText(/Severity mix/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Low (1)" })).toBeInTheDocument();
    expect(screen.queryByText("Nothing to fix here")).not.toBeInTheDocument();
  });

  it("shows no filter and no clean message when the domain has no finding", async () => {
    serve({
      notEvaluated: failed,
      result: { ...FAILED_RESULT, failureReason: null },
      live: liveDomain(null, null),
    });
    render(<DomainDetailPage />);

    const card = await header();
    expect(await within(card).findByText("Not audited")).toBeInTheDocument();
    // The run stored no public reason, so the page says what is known.
    expect(
      within(card).getByText("The audit of this domain did not finish.")
    ).toBeInTheDocument();
    expect(screen.queryByText("Nothing to fix here")).not.toBeInTheDocument();
    expect(screen.queryByText("No findings match this filter.")).not.toBeInTheDocument();
    expect(screen.queryByText("Filter")).not.toBeInTheDocument();
  });
});

describe("domain page — the run has no result for the domain", () => {
  const missing: NotEvaluated = [{ domain: "SECURITY", outcome: "MISSING" }];

  it("says it on a finished run and offers the re-audit", async () => {
    const fetchFn = serve({ notEvaluated: missing });
    render(<DomainDetailPage />);

    expect(await screen.findByText("Not audited")).toBeInTheDocument();
    const card = await header();
    expect(within(card).getByText(NO_RESULT)).toBeInTheDocument();
    expectNoGrade(card);
    expect(screen.queryByText(/hasn't been audited in this run/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Nothing to fix here")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Re-audit domain" }));

    await waitFor(() => {
      const post = fetchFn.mock.calls.find(([, init]) => init?.method === "POST");
      expect(JSON.parse(post?.[1]?.body ?? "{}")).toEqual({ domain: "SECURITY", runId: "run-1" });
    });
  });

  it("waits while the run is active", async () => {
    const fetchFn = serve({ status: "RUNNING", notEvaluated: missing });
    render(<DomainDetailPage />);

    expect(await screen.findByText("Auditing Security…")).toBeInTheDocument();
    // The first audit-one answer does not change it.
    await waitFor(() =>
      expect(fetchFn.mock.calls.some(([url]) => String(url).includes("/audit-one"))).toBe(true)
    );
    expect(screen.getByText("Auditing Security…")).toBeInTheDocument();
    expect(screen.queryByText("Not audited")).not.toBeInTheDocument();
  });

  it("keeps saying it next to the error of a failed re-audit", async () => {
    serve({
      notEvaluated: missing,
      auditOne: {
        status: "failed",
        domain: "SECURITY",
        runId: "run-1",
        error: "Insufficient credits: add funds.",
        startedAt: 1_000,
        failedAt: 5_000,
      },
    });
    render(<DomainDetailPage />);

    expect(await screen.findByText("Audit failed for Security")).toBeInTheDocument();
    expect(screen.getByText("Insufficient credits: add funds.")).toBeInTheDocument();
    expect(within(await header()).getByText(NO_RESULT)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Re-audit domain" })).toHaveLength(1);
  });

  it("keeps the empty state for a domain that is not in the run", async () => {
    serve({ notEvaluated: [{ domain: "TESTING", outcome: "MISSING" }] });
    render(<DomainDetailPage />);

    expect(await screen.findByText(/hasn't been audited in this run/i)).toBeInTheDocument();
    expect(screen.queryByText("Not audited")).not.toBeInTheDocument();
  });
});

describe("domain page — the run did not complete", () => {
  const CLOSED =
    "This run is not complete, so its domains can't be re-audited. Start a new audit on the project page.";
  const failed: NotEvaluated = [{ domain: "SECURITY", outcome: "FAILED" }];

  it.each([
    ["FAILED", "a failed result", { notEvaluated: failed, result: FAILED_RESULT }],
    ["CANCELED", "a failed result", { notEvaluated: failed, result: FAILED_RESULT }],
    ["FAILED", "an audited result", { notEvaluated: [], result: EVALUATED_RESULT }],
    ["FAILED", "no result", { notEvaluated: [{ domain: "SECURITY", outcome: "MISSING" }] }],
    ["FAILED", "a domain outside the run", { notEvaluated: [] }],
  ] as [string, string, Parameters<typeof serve>[0]][])(
    "a %s run with %s: explains the closed re-audit and links to the project",
    async (status, _case, body) => {
      serve({ ...body, status });
      render(<DomainDetailPage />);

      expect(await screen.findByText(CLOSED)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Re-audit domain" })).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open the project" })).toHaveAttribute(
        "href",
        "/projects/project-1"
      );
    }
  );

  it("offers the re-audit on a completed run, without the explanation", async () => {
    serve({ notEvaluated: failed, result: FAILED_RESULT, live: liveDomain(null, null) });
    render(<DomainDetailPage />);

    expect(await screen.findByRole("button", { name: "Re-audit domain" })).toBeEnabled();
    expect(screen.queryByText(CLOSED)).not.toBeInTheDocument();
  });
});

describe("domain page — the domain was audited", () => {
  it("shows A, 95/100 and the empty notice when it has no finding", async () => {
    serve({ notEvaluated: [], result: EVALUATED_RESULT, live: liveDomain("A", 95) });
    render(<DomainDetailPage />);

    expect(await screen.findByText("Nothing to fix here")).toBeInTheDocument();
    const card = await header();
    expect(within(card).getByRole("img", { name: "Grade A" })).toBeInTheDocument();
    expect(card).toHaveTextContent("score 95/100");
    expect(screen.queryByText("Not audited")).not.toBeInTheDocument();
    expect(screen.queryByText("No findings match this filter.")).not.toBeInTheDocument();

    // A chosen filter is a question of its own: the answer names the filter.
    fireEvent.click(screen.getByRole("button", { name: "Critical (0)" }));
    expect(screen.getByText("No findings match this filter.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing to fix here")).not.toBeInTheDocument();
  });

  it("shows the empty notice above a fixed finding", async () => {
    serve({
      notEvaluated: [{ domain: "TESTING", outcome: "FAILED" }],
      result: EVALUATED_RESULT,
      live: liveDomain("A", 95),
      findings: [finding({ source: "LLM" })],
    });
    render(<DomainDetailPage />);

    expect(await screen.findByText("Outdated base image")).toBeInTheDocument();
    expect(screen.getByText("Nothing to fix here")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Grade A" })).toBeInTheDocument();
    expect(screen.queryByText("Not audited")).not.toBeInTheDocument();
  });

  it("shows an unknown grade, not the stored one, when the live grade is absent", async () => {
    serve({ notEvaluated: [], result: { ...EVALUATED_RESULT, grade: "C", score: 75 } });
    render(<DomainDetailPage />);

    const card = await header();
    expect(await within(card).findByRole("img", { name: "Grade unknown" })).toBeInTheDocument();
    expect(card).toHaveTextContent("score --/100");
    expect(card).not.toHaveTextContent("75");
  });
});
