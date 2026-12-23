import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ScoreTrend, scoreTrendStats } from "@/components/redesign/primitives/score-trend";

describe("scoreTrendStats", () => {
  it("returns null for empty input", () => {
    expect(scoreTrendStats([])).toBeNull();
  });

  it("computes best, worst, and rounded average", () => {
    expect(
      scoreTrendStats([
        { id: "1", runNumber: 1, score: 60 },
        { id: "2", runNumber: 2, score: 90 },
      ])
    ).toEqual({ best: 90, worst: 60, avg: 75 });
  });

  it("rounds avg to nearest integer", () => {
    expect(
      scoreTrendStats([
        { id: "1", runNumber: 1, score: 60 },
        { id: "2", runNumber: 2, score: 61 },
        { id: "3", runNumber: 3, score: 61 },
      ])?.avg
    ).toBe(61);
  });
});

describe("ScoreTrend", () => {
  it("renders the empty state for no runs", () => {
    render(<ScoreTrend runs={[]} />);
    expect(screen.getByText("No runs yet")).toBeInTheDocument();
  });

  it("renders Best / Worst / Avg stat cells", () => {
    render(
      <ScoreTrend
        runs={[
          { id: "1", runNumber: 1, score: 60 },
          { id: "2", runNumber: 2, score: 90 },
        ]}
      />
    );
    expect(screen.getByText("Best")).toBeInTheDocument();
    expect(screen.getByText("Worst")).toBeInTheDocument();
    expect(screen.getByText("Avg")).toBeInTheDocument();
  });

  it("limits visible runs to maxRuns (taking the most recent)", () => {
    const runs = Array.from({ length: 20 }, (_, i) => ({
      id: String(i + 1),
      runNumber: i + 1,
      score: 50 + i,
    }));
    const { container } = render(<ScoreTrend runs={runs} maxRuns={5} />);
    expect(container.querySelectorAll("circle")).toHaveLength(5);
    // last visible run is the highest scoring (most recent)
    expect(screen.getByText(/69 · last/)).toBeInTheDocument();
  });

  it("with a single run, says the evolution starts with the second run instead of a chart", () => {
    const { container } = render(
      <ScoreTrend runs={[{ id: "1", runNumber: 1, score: 80 }]} />
    );
    expect(
      screen.getByText("One run so far. The score evolution starts with the second run.")
    ).toBeInTheDocument();
    expect(screen.queryByText("No runs yet")).toBeNull();
    expect(container.querySelectorAll("circle")).toHaveLength(0);
  });

  it("includes the engine label in the point tooltip when provided", () => {
    const { container } = render(
      <ScoreTrend
        runs={[
          { id: "1", runNumber: 1, score: 70 },
          { id: "2", runNumber: 2, score: 80, label: "OpenRouter · MiMo V2.5 Pro" },
        ]}
      />
    );

    const titles = Array.from(container.querySelectorAll("title"), (title) => title.textContent);
    expect(titles.some((text) => text?.includes("OpenRouter · MiMo V2.5 Pro"))).toBe(true);
  });

  // A11y L-07: the chart had no text alternative for the trend as a whole.
  it("hides the chart drawing and lists the plotted runs in a table", () => {
    const { container } = render(
      <ScoreTrend
        runs={[
          { id: "1", runNumber: 1, score: 60, label: "Claude CLI" },
          { id: "2", runNumber: 2, score: 90 },
        ]}
      />
    );

    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    const table = screen.getByRole("table", { name: "Score trend by run" });
    const rows = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
    expect(rows).toEqual([
      ["Run #1 · Claude CLI", "60/100"],
      ["Run #2", "90/100"],
    ]);
  });
});

describe("ScoreTrend without any score", () => {
  const NO_SCORE = "No score to plot yet. A partial audit has no overall score.";
  const partial = [
    { id: "1", runNumber: 1, score: null, label: "Claude CLI" },
    { id: "2", runNumber: 2, score: null },
  ];
  const tableRows = () =>
    within(screen.getByRole("table", { name: "Score trend by run" }))
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));

  it("keeps every partial run on the axis and in the table, with no statistics", () => {
    const { container } = render(
      <ScoreTrend runs={partial} refinementStatusByRunId={new Map([["2", "FAILED"]])} />
    );

    expect(screen.getByText(NO_SCORE)).toBeInTheDocument();
    expect(tableRows()).toEqual([
      ["Run #1 · Claude CLI", "Partial audit"],
      ["Run #2", "Partial audit"],
    ]);
    const drawn = Array.from(container.querySelectorAll("svg text"), (node) => node.textContent);
    expect(drawn).toEqual(expect.arrayContaining(["#1", "#2", "Partial audit"]));
    expect(screen.getByText("Review failed")).toBeInTheDocument();
    for (const label of ["Best", "Worst", "Avg"]) expect(screen.queryByText(label)).toBeNull();
  });

  it("a single partial run keeps its row and its review status, without a drawing", () => {
    const { container } = render(
      <ScoreTrend
        runs={partial.slice(0, 1)}
        refinementStatusByRunId={new Map([["1", "FAILED"]])}
      />
    );

    expect(screen.getByText(NO_SCORE)).toBeInTheDocument();
    expect(tableRows()).toEqual([["Run #1 · Claude CLI", "Partial audit"]]);
    expect(screen.getByText("Review failed")).toBeInTheDocument();
    expect(container.querySelector("svg text")).toBeNull();
  });
});

// A11y M-09 (2026-11-28 audit): the 10px "last" callout was white on amber-500
// (2.86:1). ink-1000 on amber-500 is 6.91:1, the pairing the amber badges use.
describe("ScoreTrend last-score callout", () => {
  it("draws its 10px label in ink-1000, not white, on the amber callout", () => {
    const { container } = render(
      <ScoreTrend
        runs={[
          { id: "1", runNumber: 1, score: 60 },
          { id: "2", runNumber: 2, score: 82 },
        ]}
      />
    );

    const label = Array.from(container.querySelectorAll("svg text")).find((node) =>
      node.textContent?.includes("· last")
    );
    expect(label).toBeDefined();
    expect(label).toHaveClass("fill-ink-1000");
    expect(label).not.toHaveClass("fill-white");
  });
});
