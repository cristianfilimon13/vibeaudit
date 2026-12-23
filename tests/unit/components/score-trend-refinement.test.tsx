import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ScoreTrend } from "@/components/redesign/primitives/score-trend";

const runs = [
  { id: "run-1", runNumber: 1, score: 71 },
  { id: "run-2", runNumber: 2, score: 78 },
];

describe("ScoreTrend refinement badges", () => {
  it("keeps the current render unchanged when no partialRefinementRunIds are passed", () => {
    render(<ScoreTrend runs={runs} />);
    expect(screen.queryByText("Partial review")).not.toBeInTheDocument();
  });

  it("renders badges only for listed run ids", () => {
    render(<ScoreTrend runs={runs} partialRefinementRunIds={new Set(["run-2"])} />);
    expect(screen.getByTestId("score-trend-refinement-run-2")).toBeInTheDocument();
    expect(screen.getByText("Partial review")).toBeInTheDocument();
    expect(screen.queryByTestId("score-trend-refinement-run-1")).not.toBeInTheDocument();
  });

  it("renders status-specific badges when refinementStatusByRunId is provided", () => {
    render(
      <ScoreTrend
        runs={runs}
        refinementStatusByRunId={new Map([
          ["run-1", null],
          ["run-2", "FAILED"],
        ])}
      />
    );

    expect(screen.getByText("Review unavailable")).toBeInTheDocument();
    expect(screen.getByText("Review failed")).toBeInTheDocument();
  });
});
