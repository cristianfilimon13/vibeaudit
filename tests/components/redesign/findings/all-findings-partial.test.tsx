import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The findings page of a run that did not audit every planned domain. It names
// those domains, and a domain without a result never reads as a clean one.

vi.mock("next/navigation", () => ({
  useParams: () => ({ runSlug: "2026-11-29" }),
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
    resolveRunSlug: () => "2026-11-29",
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import AllFindingsPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/findings/page";
import type { RunCoverage } from "@/lib/audit/coverage-message";

const REASON = "The engine stopped before the end of the audit.";
const MESSAGE =
  "Partial audit · 1 of 3 domains audited. DevOps failed. Testing has no result.";
const NO_COUNTS = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

const PARTIAL: RunCoverage = {
  basis: "plan",
  planned: 3,
  evaluated: 1,
  notEvaluated: [
    { domain: "DEVOPS", outcome: "FAILED" },
    { domain: "TESTING", outcome: "MISSING" },
  ],
  complete: false,
};

function result(id: string, domain: string, failed: boolean) {
  return {
    id,
    // The values an older version stored on a failed domain.
    grade: "A",
    score: 95,
    cleanupEffort: "XS",
    summary: failed ? "DevOps is in good shape." : "Security is in good shape.",
    domainFailed: failed,
    failureReason: failed ? REASON : null,
    auditPrompt: { domain, name: domain },
  };
}

function finding(id: string, resultId: string, domain: string, status = "OPEN") {
  return {
    id,
    severity: "HIGH",
    reviewedSeverity: null,
    visibleInReport: true,
    status,
    title: `Finding ${id}`,
    description: "Description",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    findingRef: id,
    category: domain,
    source: "STATIC_ANALYZER" as const,
    analyzerRun: null,
    auditResultId: resultId,
    auditResult: { auditPrompt: { domain } },
  };
}

function serve({
  findings = [],
  coverage = PARTIAL,
  status = "COMPLETED",
}: {
  findings?: ReturnType<typeof finding>[];
  coverage?: RunCoverage;
  status?: string;
}) {
  global.fetch = vi.fn().mockImplementation((input: string | URL) => {
    const body = String(input).includes("/findings")
      ? {
          data: findings,
          pagination: { page: 1, limit: 100, total: findings.length, totalPages: 1 },
        }
      : {
          id: "run-1",
          status,
          createdAt: "2026-11-29T00:00:00.000Z",
          completedAt: "2026-11-29T01:00:00.000Z",
          branch: "main",
          project: {
            id: "project-1",
            name: "Project 1",
            repoType: "filesystem",
            repoPath: "/tmp/project-1",
            branch: "main",
          },
          coverage,
          results: [
            result("result-1", "SECURITY", false),
            result("result-2", "DEVOPS", coverage.notEvaluated.length > 0),
          ],
          liveGrade: {
            overall: {
              grade: null,
              score: null,
              cleanupEffort: null,
              allClear: false,
              counts: { ...NO_COUNTS, HIGH: findings.length },
            },
            domains: {
              "result-1": { grade: "A", score: 95, cleanupEffort: "XS", counts: NO_COUNTS },
              "result-2": { grade: null, score: null, cleanupEffort: null, counts: NO_COUNTS },
            },
          },
        };
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
  }) as unknown as typeof fetch;
}

async function group(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { name });
  const section = heading.closest("section");
  if (!section) throw new Error(`no section around ${name}`);
  return section;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("all-findings page of a partial run", () => {
  it("names the domains that were not audited and links to them", async () => {
    serve({ findings: [finding("H-01", "result-1", "SECURITY")] });
    render(<AllFindingsPage />);

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    const links = within(
      screen.getByRole("list", { name: "Domains that were not audited" })
    ).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/projects/project-1/runs/2026-11-29/domains/devops",
      "/projects/project-1/runs/2026-11-29/domains/testing",
    ]);
  });

  it("says it when the run has no finding", async () => {
    serve({});
    render(<AllFindingsPage />);

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(screen.getByText("No findings in this run.")).toBeInTheDocument();
  });

  it("counts the planned domains, with and without a filter", async () => {
    serve({ findings: [finding("H-01", "result-1", "SECURITY")] });
    render(<AllFindingsPage />);

    await screen.findByText("Finding H-01");
    const facts = screen.getByRole("heading", { level: 1 }).nextElementSibling;
    expect(facts).toHaveTextContent("1 findings·3 domains");
    fireEvent.click(screen.getByRole("button", { name: "High (1)" }));
    expect(facts).toHaveTextContent("1 findings·3 domains");
  });

  it("shows why a failed domain has no finding, not a clean domain", async () => {
    serve({ findings: [finding("H-01", "result-1", "SECURITY")] });
    render(<AllFindingsPage />);

    const devops = await group("DevOps");
    expect(within(devops).getByText("Not audited")).toBeInTheDocument();
    expect(within(devops).getByText(REASON)).toBeInTheDocument();
    expect(within(devops).queryByText("No findings in this domain.")).not.toBeInTheDocument();
    expect(within(devops).queryByRole("img", { name: /grade/i })).not.toBeInTheDocument();
    // The audited domain keeps its grade.
    const security = await group("Security");
    expect(within(security).getByRole("img", { name: "Grade A" })).toBeInTheDocument();
    expect(within(security).queryByText("Not audited")).not.toBeInTheDocument();
  });

  it("keeps a fixed finding of a failed domain without the clean message or the old summary", async () => {
    serve({ findings: [finding("H-02", "result-2", "DEVOPS", "FIXED")] });
    render(<AllFindingsPage />);

    const devops = await group("DevOps");
    expect(within(devops).getByText("Finding H-02")).toBeInTheDocument();
    expect(within(devops).getByText(REASON)).toBeInTheDocument();
    expect(within(devops).queryByText("Nothing to fix here")).not.toBeInTheDocument();
    expect(within(devops).queryByText("DevOps is in good shape.")).not.toBeInTheDocument();
  });

  it("promises no score points for a finding of a failed domain", async () => {
    serve({
      findings: [
        finding("H-01", "result-1", "SECURITY"),
        finding("H-02", "result-2", "DEVOPS"),
      ],
    });
    render(<AllFindingsPage />);

    fireEvent.click(await screen.findByRole("button", { name: /Finding H-02/ }));
    // The details of both rows are in the page; only the open one is visible.
    const details = (id: string) =>
      screen.getByRole("button", { name: new RegExp(`Finding ${id}`) }).parentElement;
    expect(details("H-02")).toHaveTextContent("WCAG ref");
    expect(details("H-02")).not.toHaveTextContent("Score impact");
    expect(details("H-01")).toHaveTextContent("Score impact");
  });

  it("shows no coverage notice on a complete run or on a run that still works", async () => {
    serve({
      findings: [finding("H-01", "result-1", "SECURITY")],
      coverage: { basis: "plan", planned: 2, evaluated: 2, notEvaluated: [], complete: true },
    });
    const { unmount } = render(<AllFindingsPage />);
    await screen.findByText("Finding H-01");
    expect(screen.queryByText(/Partial audit/)).not.toBeInTheDocument();
    unmount();

    serve({ findings: [finding("H-01", "result-1", "SECURITY")], status: "RUNNING" });
    render(<AllFindingsPage />);
    await screen.findByText("Finding H-01");
    await waitFor(() => expect(screen.queryByText(/Partial audit/)).not.toBeInTheDocument());
  });
});
