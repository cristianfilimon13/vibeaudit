import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/components/dashboard/stats-cards", () => ({ StatsCards: () => null }));
vi.mock("@/components/dashboard/recent-runs", () => ({ RecentRuns: () => <p>Recent runs</p> }));

import DashboardPage from "@/app/(dashboard)/dashboard/page";
import type { RunCoverage } from "@/lib/audit/coverage-message";

const COMPLETE: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 16,
  notEvaluated: [],
  complete: true,
};
const PARTIAL: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 15,
  notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
  complete: false,
};
const NO_FINDINGS = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

interface RunOverrides {
  status?: string;
  offMain?: boolean;
  overallGrade?: string | null;
  overallCleanupEffort?: string | null;
  coverage?: RunCoverage | null;
  severityCounts?: typeof NO_FINDINGS;
}

function run(slug: string, overrides: RunOverrides = {}) {
  return {
    id: slug,
    slug,
    status: "COMPLETED",
    offMain: false,
    overallGrade: "B",
    overallCleanupEffort: "S",
    coverage: COMPLETE,
    severityCounts: { ...NO_FINDINGS, HIGH: 1, MEDIUM: 2 },
    project: { id: "p1", slug: "widgets", name: "Widgets" },
    ...overrides,
  };
}

function serveRuns(recentRuns: ReturnType<typeof run>[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ stats: { projects: 1 }, recentRuns, statusCounts: {}, allProjects: [] }),
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// It shows the project's name with a grade, so it must be the project's own grade.
describe("DashboardPage, latest check-up", () => {
  it("is the latest completed run on the main branch", async () => {
    serveRuns([
      run("running", { status: "RUNNING" }),
      run("feature", { offMain: true }),
      run("main-run"),
    ]);

    render(<DashboardPage />);

    expect(await screen.findByRole("link", { name: "Open run" })).toHaveAttribute(
      "href",
      "/projects/widgets/runs/main-run"
    );
  });

  it("is absent when every completed run is off the main branch", async () => {
    serveRuns([run("feature", { offMain: true })]);

    render(<DashboardPage />);

    expect(await screen.findByText("Recent runs")).toBeInTheDocument();
    expect(screen.queryByText("Latest check-up")).not.toBeInTheDocument();
  });

  it("says how much was audited when that run is partial, and links the domain that was not", async () => {
    serveRuns([
      run("partial-run", {
        overallGrade: null,
        overallCleanupEffort: null,
        coverage: PARTIAL,
        severityCounts: NO_FINDINGS,
      }),
      run("older-run"),
    ]);

    render(<DashboardPage />);

    expect(
      await screen.findByText("Partial audit · 15 of 16 domains audited. DevOps failed.")
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "DevOps" })).toHaveAttribute(
      "href",
      "/projects/widgets/runs/partial-run/domains/devops"
    );
    // It does not fall back to the grade of the older run.
    expect(screen.queryByRole("img", { name: /^grade/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Clean bill of health/)).not.toBeInTheDocument();
  });

  it("shows the grade when every domain of that run was audited", async () => {
    serveRuns([run("main-run")]);

    render(<DashboardPage />);

    expect(await screen.findByRole("img", { name: "Grade B" })).toBeInTheDocument();
    expect(screen.queryByText(/Partial audit/)).not.toBeInTheDocument();
  });
});
