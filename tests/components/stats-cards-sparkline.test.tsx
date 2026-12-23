import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { StatsCards, type DashboardStats } from "@/components/dashboard/stats-cards";

const STATS: DashboardStats = {
  projects: 2,
  newProjectCount: 0,
  activeProjectCount: 1,
  projectNames: ["Alpha", "Beta"],
  runs: 6,
  runsPerDay: [
    { date: "2026-11-20", count: 0 },
    { date: "2026-11-21", count: 4 },
    { date: "2026-11-22", count: 2 },
  ],
  openFindings: 10,
  openFindingsVsLastWeek: 0,
  openFindingsBySeverity: { CRITICAL: 1, HIGH: 2, MEDIUM: 3, LOW: 4, INFO: 0 },
};

function cellTexts(row: HTMLElement) {
  return within(row)
    .getAllByRole("cell")
    .map((cell) => cell.textContent);
}

// The API keys each day as a UTC date ("2026-11-20"), so the labels read the
// UTC day. A local-time label shows the day before in any zone west of UTC.
// A11y M-12: the sparkline had no text alternative for its daily values.
describe("StatsCards, runs-per-day sparkline", () => {
  it("hides the chart from assistive technology", () => {
    const { container } = render(<StatsCards stats={STATS} />);

    expect(container.querySelector("svg polyline")?.closest("svg")).toHaveAttribute(
      "aria-hidden",
      "true"
    );
  });

  it("gives every day's count in a screen-reader table", () => {
    render(<StatsCards stats={STATS} />);

    const table = screen.getByRole("table", { name: "Runs per day" });
    expect(table).toHaveClass("sr-only");
    const rows = within(table).getAllByRole("row");
    // The header row plus one row per day.
    expect(rows).toHaveLength(1 + STATS.runsPerDay.length);
    expect(cellTexts(rows[1])).toEqual(["20 Nov", "0 runs"]);
    expect(cellTexts(rows[2])).toEqual(["21 Nov", "4 runs"]);
    expect(cellTexts(rows[3])).toEqual(["22 Nov", "2 runs"]);
  });

  it("says 1 run, not 1 runs", () => {
    render(
      <StatsCards
        stats={{
          ...STATS,
          runsPerDay: [
            { date: "2026-11-20", count: 1 },
            { date: "2026-11-21", count: 0 },
          ],
        }}
      />
    );

    expect(screen.getByRole("cell", { name: "1 run" })).toBeInTheDocument();
  });

  it("renders neither chart nor table with fewer than two days", () => {
    render(
      <StatsCards stats={{ ...STATS, runsPerDay: [{ date: "2026-11-20", count: 1 }] }} />
    );

    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("labels each day by its UTC date, in any time zone", () => {
    render(<StatsCards stats={STATS} />);

    const labels = screen.getByText("runs / day").parentElement!;
    expect(labels).toHaveTextContent("20 Novruns / day22 Nov");
  });
});
