import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// [Bug] severity mix and filter chips count different numbers.
// The severity mix, the filter chips, the filter, the row badge and the list
// order use one severity: the reviewed one (`reviewedSeverity ?? severity`),
// the one the grade uses. The chips count the same set as the mix. A false
// positive leaves the Active section for its own "False positive" section.

const mockUseParams = vi.hoisted(() => vi.fn());
const mockSetContext = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound");
  },
}));

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: mockSetContext }),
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
import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

function finding(
  ref: string,
  severity: string,
  status: string,
  reviewedSeverity: string | null = null
) {
  return {
    id: ref,
    severity,
    reviewedSeverity,
    visibleInReport: true,
    status,
    title: `Finding ${ref}`,
    description: "Description",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    findingRef: ref,
    category: "SECURITY",
    source: "LLM" as const,
    analyzerRun: null,
    auditResultId: "result-1",
    auditResult: { auditPrompt: { domain: "SECURITY" } },
  };
}

// The API orders by the auditor's severity. H-02 is HIGH for the auditor and
// MEDIUM for the reviewer. Grade-bearing set: H-04 (HIGH), H-02 and M-01
// (MEDIUM). M-02 is a false positive; C-01 is fixed; L-01 is an accepted risk.
const findings = [
  finding("C-01", "CRITICAL", "FIXED"),
  finding("H-02", "HIGH", "OPEN", "MEDIUM"),
  finding("H-04", "HIGH", "OPEN"),
  finding("M-01", "MEDIUM", "OPEN"),
  finding("M-02", "MEDIUM", "FALSE_POSITIVE"),
  finding("L-01", "LOW", "ACCEPTED_RISK"),
];

const zero = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };
const liveCounts = { ...zero, HIGH: 1, MEDIUM: 2 };

// Explain the surprise: the chips count the Active rows, but a filter also
// shows the matching rows of the other sections ("Critical (0)" above a FIXED
// critical). The note says so, and only when such rows exist.
const CHIPS_NOTE =
  "The counts cover the Active findings. A filter also shows the matching findings in the Accepted risk, False positive and Resolved / Fixed sections.";

function installFetch(rows = findings) {
  global.fetch = vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.includes("/findings")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          data: rows,
          pagination: { page: 1, limit: 100, total: rows.length, totalPages: 1 },
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        id: "run-1",
        status: "COMPLETED",
        createdAt: "2026-11-29T00:00:00.000Z",
        completedAt: "2026-11-29T01:00:00.000Z",
        branch: "main",
        project: {
          id: "project-1",
          name: "Project 1",
          repoType: "filesystem",
          repoPath: "/tmp/project-1",
          branch: "main",
          _count: { auditRuns: 1 },
        },
        results: [
          {
            id: "result-1",
            grade: "C",
            score: 70,
            durationMs: 1000,
            auditPrompt: { domain: "SECURITY", name: "Security" },
            severityCounts: { ...zero, CRITICAL: 1, HIGH: 2, MEDIUM: 2, LOW: 1 },
            hiddenCount: 0,
          },
        ],
        liveGrade: {
          overall: { grade: "C", cleanupEffort: "S", score: 70, counts: liveCounts },
          domains: {
            "result-1": { grade: "C", cleanupEffort: "S", score: 70, counts: liveCounts },
          },
          allClear: false,
        },
      }),
    }) as unknown as Response;
  }) as unknown as typeof fetch;
}

// The rows under a tier heading ("Active", "False positive", ...), by ref.
function refsUnder(heading: string): string[] {
  const label = screen.getByText(heading, { selector: "div" });
  const section = label.parentElement as HTMLElement;
  return within(section)
    .getAllByRole("button", { expanded: false })
    .map((row) => row.textContent?.match(/[A-Z]-\d\d/)?.[0] ?? "");
}

function row(ref: string) {
  return screen
    .getAllByRole("button", { expanded: false })
    .find((button) => button.textContent?.includes(ref)) as HTMLElement;
}

const pages = [
  {
    name: "domain page",
    params: { runSlug: "2026-11-29", domain: "security" },
    Page: DomainDetailPage,
  },
  {
    name: "all-findings page",
    params: { runSlug: "2026-11-29" },
    Page: AllFindingsPage,
  },
];

describe.each(pages)("$name: the mix and the filters count the same findings", ({ params, Page }) => {
  beforeEach(() => {
    mockUseParams.mockReturnValue(params);
    mockSetContext.mockClear();
    installFetch();
  });

  it("gives the chips the counts of the severity mix", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-04")).toBeInTheDocument());

    expect(screen.getByRole("button", { name: "All (3)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Critical (0)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "High (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Medium (2)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Low (0)" })).toBeInTheDocument();
  });

  it("drops the note that explained the old split", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-04")).toBeInTheDocument());

    expect(screen.queryByText(/The filters and the list/)).not.toBeInTheDocument();
  });

  it("says what the chips count when rows sit outside Active", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-04")).toBeInTheDocument());

    expect(screen.getByText(CHIPS_NOTE)).toBeInTheDocument();
  });

  it("shows no chips note when every row is Active", async () => {
    installFetch(findings.filter((item) => item.status === "OPEN"));
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-04")).toBeInTheDocument());

    expect(screen.queryByText(CHIPS_NOTE)).not.toBeInTheDocument();
  });

  it("shows the reviewed severity on the row, with the auditor's severity beside it", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-02")).toBeInTheDocument());

    const reviewed = row("H-02");
    expect(within(reviewed).getByText("medium")).toBeInTheDocument();
    expect(within(reviewed).queryByText("high")).not.toBeInTheDocument();
    expect(within(reviewed).getByText("auditor: High")).toBeInTheDocument();
    // A row the reviewer left alone has no marker.
    expect(within(row("H-04")).queryByText(/auditor:/)).not.toBeInTheDocument();
  });

  it("orders the active rows by the reviewed severity", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-02")).toBeInTheDocument());

    expect(refsUnder("Active")).toEqual(["H-04", "H-02", "M-01"]);
  });

  it("filters on the reviewed severity", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-02")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "High (1)" }));
    expect(refsUnder("Active")).toEqual(["H-04"]);

    fireEvent.click(screen.getByRole("button", { name: "Medium (2)" }));
    expect(refsUnder("Active")).toEqual(["H-02", "M-01"]);
  });

  it("moves a false positive out of Active into its own section", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding M-02")).toBeInTheDocument());

    expect(refsUnder("Active")).not.toContain("M-02");
    expect(refsUnder("False positive")).toEqual(["M-02"]);
  });

  it("gives the sidebar the reviewed severity", async () => {
    render(<Page />);
    await waitFor(() => expect(screen.getByText("Finding H-02")).toBeInTheDocument());

    const contexts = mockSetContext.mock.calls
      .map(([context]) => context)
      .filter((context) => context.kind === "findings" && context.items.length > 0);
    const items = contexts.at(-1).items as Array<{ id: string; severity: string }>;
    expect(items.find((item) => item.id === "H-02")?.severity).toBe("MEDIUM");
  });
});

describe("all-findings page, the results it groups on", () => {
  const otherResult = (fields: Record<string, unknown>) => ({
    id: "result-2",
    grade: "A",
    score: 96,
    cleanupEffort: "XS",
    domainFailed: false,
    durationMs: 1000,
    auditPrompt: { domain: "DEVOPS", name: "DevOps" },
    severityCounts: { ...zero, LOW: 1 },
    hiddenCount: 0,
    ...fields,
  });

  function serveRun(results: unknown[], rows: unknown[]) {
    installFetch(rows as typeof findings);
    const serve = global.fetch;
    global.fetch = vi.fn(async (input: string | URL) => {
      const response = await serve(input as string);
      if (String(input).includes("/findings")) return response;
      const run = (await response.json()) as { results: unknown[] };
      return { ok: true, json: async () => ({ ...run, results: [...run.results, ...results] }) };
    }) as unknown as typeof fetch;
  }

  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-29" });
  });

  it("shows no grade or effort on a domain whose audit failed, and lists it first", async () => {
    serveRun(
      [otherResult({ domainFailed: true })],
      [
        finding("H-01", "HIGH", "OPEN"),
        {
          ...finding("L-01", "LOW", "OPEN"),
          auditResultId: "result-2",
          auditResult: { auditPrompt: { domain: "DEVOPS" } },
        },
      ]
    );

    render(<AllFindingsPage />);
    const heading = await screen.findByRole("heading", { name: "DevOps" });

    const group = heading.closest("section") as HTMLElement;
    expect(within(group).getByText("Finding L-01")).toBeInTheDocument();
    expect(within(group).queryByRole("img", { name: /^Grade [A-F]/ })).toBeNull();
    expect(within(group).queryByRole("img", { name: /^Cleanup effort (XS|S|M|L|XL)$/ })).toBeNull();
    const security = screen.getByRole("heading", { name: "Security" });
    expect(heading.compareDocumentPosition(security)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("leaves out the findings of a result that is not in the run anymore", async () => {
    serveRun(
      [],
      [
        finding("H-01", "HIGH", "OPEN"),
        { ...finding("H-02", "HIGH", "OPEN"), auditResultId: "older-result" },
      ]
    );

    render(<AllFindingsPage />);

    expect(await screen.findByText("Finding H-01")).toBeInTheDocument();
    expect(screen.queryByText("Finding H-02")).toBeNull();
  });
});
