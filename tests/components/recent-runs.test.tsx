import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RecentRuns, type DashboardRun } from "@/components/dashboard/recent-runs";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { WATCHDOG_MAX_RETRIES } from "@/lib/watchdog-constants";

const baseRun: DashboardRun = {
  id: "run-1",
  slug: "run-1",
  status: "RUNNING",
  retryCount: 0,
  overallGrade: null,
  overallCleanupEffort: null,
  completedAt: null,
  createdAt: "2026-05-22T00:00:00.000Z",
  startedAt: null,
  errorMessage: null,
  project: { id: "project-1", slug: "project-one", name: "Project One" },
  runNumber: 1,
  score: null,
  findingCount: 0,
  severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
  durationMs: null,
};

function renderRecentRuns(runs: DashboardRun[]) {
  return render(
    <RecentRuns
      runs={runs}
      statusCounts={{
        COMPLETED: runs.filter((run) => run.status === "COMPLETED").length,
        RUNNING: runs.filter((run) =>
          ["RUNNING", "PARSING", "REFINING"].includes(run.status)
        ).length,
        FAILED: runs.filter((run) => run.status === "FAILED").length,
      }}
      allProjects={[{ id: "project-1", name: "Project One" }]}
    />
  );
}

describe("RecentRuns", () => {
  it("renders an empty state when there are no runs", () => {
    renderRecentRuns([]);

    expect(
      screen.getByText("No audit runs yet — trigger your first audit from a project.")
    ).toBeInTheDocument();
  });

  it("shows the retry badge for running runs with retryCount", () => {
    renderRecentRuns([
      {
        ...baseRun,
        retryCount: 2,
      },
    ]);

    expect(screen.getByText(`RUNNING (retry 2/${WATCHDOG_MAX_RETRIES})`)).toBeInTheDocument();
  });

  it("keeps the standard Running badge when retryCount is zero", () => {
    renderRecentRuns([baseRun]);

    expect(screen.getByText("RUNNING")).toBeInTheDocument();
    expect(screen.queryByText(/Retry/)).not.toBeInTheDocument();
  });

  it.each([
    ["FAILED", "Failed"],
    ["PENDING", "Pending"],
  ])("renders %s as %s", (status, label) => {
    renderRecentRuns([{ ...baseRun, status }]);

    expect(screen.getByText(label.toUpperCase())).toBeInTheDocument();
  });

  it("renders completed runs with the grade and complete status", () => {
    renderRecentRuns([
      {
        ...baseRun,
        status: "COMPLETED",
        retryCount: 3,
        overallGrade: "A",
        completedAt: "2026-05-22T01:00:00.000Z",
        score: 95,
      },
    ]);

    const link = screen.getByRole("link", { name: /Project One/i });
    expect(within(link).getByText("COMPLETE")).toBeInTheDocument();
    expect(screen.getByText("A")).toBeInTheDocument();
  });

  // A11y M-09: the selected status tab showed by colour alone, and its name
  // ran the label into the count ("Complete1").
  it("exposes the selected status tab as aria-pressed, with a spaced name", () => {
    renderRecentRuns([{ ...baseRun, status: "COMPLETED" }]);

    expect(screen.getByRole("button", { name: "All 1" })).toHaveAttribute("aria-pressed", "true");
    const complete = screen.getByRole("button", { name: "Complete 1" });
    expect(complete).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(complete);
    expect(complete).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "All 1" })).toHaveAttribute("aria-pressed", "false");
  });

  // A11y H-04: the mini bar had no legend; only the critical count showed as text.
  it("lists the non-zero graded counts under the severity bar, hidden from screen readers", () => {
    renderRecentRuns([
      {
        ...baseRun,
        status: "COMPLETED",
        overallGrade: "C",
        score: 70,
        findingCount: 6,
        severityCounts: { CRITICAL: 2, HIGH: 3, MEDIUM: 1, LOW: 0, INFO: 0 },
      },
    ]);

    expect(screen.getByText("C2 H3 M1")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("2 critical findings, 3 high findings, 1 medium finding")).toHaveClass(
      "sr-only"
    );
  });

  // A11y M-03: an empty filter result was plain text.
  it("announces the empty filter result as a status", () => {
    renderRecentRuns([{ ...baseRun, status: "COMPLETED" }]);

    fireEvent.click(screen.getByRole("button", { name: "Failed 0" }));

    expect(screen.getByRole("status")).toHaveTextContent("No runs match the current filter.");
  });

  // A11y M-09: amber-500 is 2.86:1 on a light card.
  it("keeps small amber text at 4.5:1 in both themes", () => {
    renderRecentRuns([baseRun]);

    const running = screen.getByText("RUNNING").parentElement!;
    expect(running).toHaveClass("text-amber-700", "dark:text-amber-400");
    expect(running).not.toHaveClass("text-amber-500");
  });

  it("keeps the live marker at 4.5:1 in both themes", () => {
    renderRecentRuns([{ ...baseRun, findingCount: 0 }]);

    const live = screen.getByText("•• live");
    expect(live).toHaveClass("text-amber-700", "dark:text-amber-400");
    expect(live).not.toHaveClass("text-amber-500");
  });

  describe("runs on other branches", () => {
    const completed = (
      day: number,
      findingCount: number,
      source: { branch: string; offMain: boolean }
    ) => ({
      ...baseRun,
      ...source,
      id: `run-${day}`,
      status: "COMPLETED",
      headSha: `${day}abcdef0123456789`,
      createdAt: `2026-05-${day}T00:00:00.000Z`,
      completedAt: `2026-05-${day}T01:00:00.000Z`,
      findingCount,
    });
    const MAIN = { branch: "main", offMain: false };
    const AUTH = { branch: "fix/auth", offMain: true };

    const deltaOf = (source: string) =>
      screen.getByText(source).closest("a")!.textContent!.match(/[▲▼] \d+|±0/)?.[0] ?? null;

    it("show their code and the note", () => {
      renderRecentRuns([completed(11, 5, AUTH), completed(10, 9, MAIN)]);

      expect(screen.getByText("fix/auth@11abcde · not on main")).toBeInTheDocument();
      expect(screen.getByText("main@10abcde")).toBeInTheDocument();
    });

    // A delta across branches would measure the branch, not the fix.
    it("take no delta from the main branch, and give it none", () => {
      renderRecentRuns([
        completed(14, 7, MAIN),
        completed(13, 2, AUTH),
        completed(12, 5, AUTH),
        completed(11, 5, { branch: "fix/ui", offMain: true }),
        completed(10, 9, MAIN),
      ]);

      expect(deltaOf("main@14abcde")).toBe("▼ 2");
      expect(deltaOf("fix/auth@13abcde · not on main")).toBe("▼ 3");
      expect(deltaOf("fix/auth@12abcde · not on main")).toBeNull();
      expect(deltaOf("fix/ui@11abcde · not on main")).toBeNull();
      expect(deltaOf("main@10abcde")).toBeNull();
    });
  });

  describe("partial runs", () => {
    const PARTIAL: RunCoverage = {
      basis: "plan",
      planned: 16,
      evaluated: 15,
      notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
      complete: false,
    };
    const COMPLETE: RunCoverage = { ...PARTIAL, evaluated: 16, notEvaluated: [], complete: true };
    const MESSAGE = "Partial audit · 15 of 16 domains audited. DevOps failed.";

    const completed = (
      runNumber: number,
      findingCount: number,
      coverage: RunCoverage
    ): DashboardRun => ({
      ...baseRun,
      id: `run-${runNumber}`,
      runNumber,
      status: "COMPLETED",
      createdAt: `2026-05-${10 + runNumber}T00:00:00.000Z`,
      completedAt: `2026-05-${10 + runNumber}T01:00:00.000Z`,
      // An old payload could still carry a grade and a score: they must not show.
      overallGrade: "A",
      overallCleanupEffort: "XS",
      score: 95,
      findingCount,
      severityCounts: { ...baseRun.severityCounts, HIGH: findingCount },
      coverage,
    });
    const rowOf = (runNumber: number) => screen.getByText(`#${runNumber}`).closest("a")!;
    const deltaOf = (runNumber: number) =>
      rowOf(runNumber).textContent!.match(/[▲▼] \d+|±0/)?.[0] ?? null;

    it("show the coverage message and no grade, effort or score", () => {
      renderRecentRuns([completed(2, 3, PARTIAL), completed(1, 4, COMPLETE)]);

      const partial = within(rowOf(2));
      expect(partial.getByText(MESSAGE)).toBeInTheDocument();
      expect(partial.queryByRole("img", { name: /^grade/i })).not.toBeInTheDocument();
      expect(partial.queryByText("XS")).not.toBeInTheDocument();
      expect(partial.queryByText("95")).not.toBeInTheDocument();
      // The findings it has still count.
      expect(partial.getByText("3")).toBeInTheDocument();
      expect(partial.getByText("H3")).toBeInTheDocument();

      const complete = within(rowOf(1));
      expect(complete.getByRole("img", { name: "Grade A" })).toBeInTheDocument();
      expect(complete.getByText("95")).toBeInTheDocument();
      expect(complete.queryByText(/Partial audit/)).not.toBeInTheDocument();
    });

    it("show no zero that would read as a clean audit", () => {
      renderRecentRuns([completed(1, 0, PARTIAL)]);

      expect(within(rowOf(1)).queryByText("0")).not.toBeInTheDocument();
    });

    // The row is one link: a link in the message would nest in it.
    it("keep the row one link", () => {
      renderRecentRuns([completed(1, 3, PARTIAL)]);

      expect(screen.getAllByRole("link")).toHaveLength(1);
    });

    // A delta against a partial run would measure the domains it left out, not the fix.
    it("take no delta, and the next complete run compares with the last complete one", () => {
      renderRecentRuns([
        completed(3, 7, COMPLETE),
        completed(2, 1, PARTIAL),
        completed(1, 9, COMPLETE),
      ]);

      expect(deltaOf(3)).toBe("▼ 2");
      expect(deltaOf(2)).toBeNull();
      expect(deltaOf(1)).toBeNull();
      // The delta skips run #2, so it names the run it compares with.
      expect(within(rowOf(3)).getByText("vs #1")).toBeInTheDocument();
    });

    it("name no baseline when the delta compares with the run right before", () => {
      renderRecentRuns([completed(2, 7, COMPLETE), completed(1, 9, COMPLETE)]);

      expect(deltaOf(2)).toBe("▼ 2");
      expect(screen.queryByText(/^vs #/)).toBeNull();
    });
  });
});
