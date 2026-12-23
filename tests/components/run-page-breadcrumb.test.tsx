import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A domain page and "All findings" belong to one run, but the user opens them
// from two places. From the project page (which shows the latest run) the only
// way back is the project: one "‹ Back to <project>" link. From a run page (or
// a bookmark) the breadcrumb is the full trail, and each crumb links where its
// label says. No crumb is labelled "dashboard" while it links to the run.

const mockUseParams = vi.hoisted(() => vi.fn());
const mockSearchParams = vi.hoisted(() => ({ current: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useSearchParams: () => mockSearchParams.current,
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

vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";
import AllFindingsPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/findings/page";

const PROJECT_HREF = "/projects/project-1";
const RUN_HREF = "/projects/project-1/runs/2026-05-23";

const SECURITY_RESULT = {
  id: "result-1",
  grade: "B",
  score: 85,
  durationMs: 1000,
  auditPrompt: { domain: "SECURITY", name: "Security" },
  severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
};

const FINDING = {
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
  category: "SECURITY",
  source: "LLM",
  analyzerRun: null,
  auditResult: { auditPrompt: { domain: "SECURITY" } },
};

function serveRun(opts: { withResult: boolean; runNumber: number | null }) {
  global.fetch = vi.fn((input: string | URL) => {
    const url = String(input);
    if (url.includes("/audit-one")) {
      return Promise.resolve({ ok: true, json: async () => ({ status: "idle" }) });
    }
    if (url.includes("/findings")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          data: opts.withResult ? [FINDING] : [],
          pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        id: "run-1",
        runNumber: opts.runNumber,
        status: "COMPLETED",
        createdAt: "2026-05-23T12:00:00.000Z",
        completedAt: "2026-05-23T13:00:00.000Z",
        project: {
          id: "project-1",
          name: "Project 1",
          repoType: "filesystem",
          repoPath: "/tmp/repo",
          branch: "main",
          _count: { auditRuns: 1 },
        },
        results: opts.withResult ? [SECURITY_RESULT] : [],
        liveGrade: null,
      }),
    });
  }) as unknown as typeof fetch;
}

async function breadcrumb(): Promise<HTMLElement> {
  return screen.findByRole("navigation", { name: "Breadcrumb" });
}

function expectBackToProjectOnly(nav: HTMLElement) {
  const links = within(nav).getAllByRole("link");
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAccessibleName("Back to Project 1");
  expect(links[0]).toHaveAttribute("href", PROJECT_HREF);
}

function expectFullTrail(nav: HTMLElement, current: string, runLabel: RegExp) {
  const links = within(nav).getAllByRole("link");
  expect(links).toHaveLength(2);
  expect(links[0]).toHaveAccessibleName("Project 1");
  expect(links[0]).toHaveAttribute("href", PROJECT_HREF);
  expect(links[1]).toHaveAccessibleName(runLabel);
  expect(links[1]).toHaveAttribute("href", RUN_HREF);
  expect(within(nav).getByText(current)).toHaveAttribute("aria-current", "page");
}

beforeEach(() => {
  mockSearchParams.current = new URLSearchParams();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("domain page breadcrumb", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23", domain: "security" });
  });

  it("shows only a link back to the project when opened from the project page", async () => {
    mockSearchParams.current = new URLSearchParams("from=project");
    serveRun({ withResult: true, runNumber: 7 });
    render(<DomainDetailPage />);

    expectBackToProjectOnly(await breadcrumb());
    expect(screen.queryByRole("link", { name: /dashboard/i })).not.toBeInTheDocument();
  });

  it("shows project / run / domain when opened from a run", async () => {
    serveRun({ withResult: true, runNumber: 7 });
    render(<DomainDetailPage />);

    expectFullTrail(await breadcrumb(), "Security", /^Run #7 · \d{1,2} May 2026$/);
    expect(screen.queryByRole("link", { name: /dashboard/i })).not.toBeInTheDocument();
  });

  it("labels the run crumb without a number when the run has none", async () => {
    serveRun({ withResult: true, runNumber: null });
    render(<DomainDetailPage />);

    expectFullTrail(await breadcrumb(), "Security", /^Run · \d{1,2} May 2026$/);
  });

  it("keeps the same breadcrumb while the domain has no results yet", async () => {
    mockSearchParams.current = new URLSearchParams("from=project");
    serveRun({ withResult: false, runNumber: 7 });
    render(<DomainDetailPage />);

    expectBackToProjectOnly(await breadcrumb());
  });

  it("shows the full trail while the domain has no results yet, opened from a run", async () => {
    serveRun({ withResult: false, runNumber: 7 });
    render(<DomainDetailPage />);

    expectFullTrail(await breadcrumb(), "Security", /^Run #7 · \d{1,2} May 2026$/);
  });
});

describe("all findings breadcrumb", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-05-23" });
  });

  it("shows only a link back to the project when opened from the project page", async () => {
    mockSearchParams.current = new URLSearchParams("from=project");
    serveRun({ withResult: true, runNumber: 7 });
    render(<AllFindingsPage />);

    expectBackToProjectOnly(await breadcrumb());
    expect(screen.queryByRole("link", { name: /dashboard/i })).not.toBeInTheDocument();
  });

  it("shows project / run / All findings without the project origin", async () => {
    serveRun({ withResult: true, runNumber: 7 });
    render(<AllFindingsPage />);

    expectFullTrail(await breadcrumb(), "All findings", /^Run #7 · \d{1,2} May 2026$/);
  });
});
