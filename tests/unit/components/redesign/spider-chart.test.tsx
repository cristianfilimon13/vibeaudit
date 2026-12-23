import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SpiderChart, spiderPoints } from "@/components/redesign/primitives/spider-chart";

const axes = Array.from({ length: 16 }).map((_, index) => ({
  id: String(index),
  label: `Domain ${index}`,
  score: 70 + index,
}));

describe("SpiderChart", () => {
  it("computes 16 axis points", () => {
    expect(spiderPoints(axes)).toHaveLength(16);
  });

  it("renders both series when compare is enabled", () => {
    render(<SpiderChart current={axes} previous={axes} compare score={82} grade="B" />);
    expect(screen.getByTestId("current-series")).toBeInTheDocument();
    expect(screen.getByTestId("previous-series")).toBeInTheDocument();
  });

  it("hides previous series when compare is false", () => {
    render(<SpiderChart current={axes} previous={axes} compare={false} score={82} grade="B" />);
    expect(screen.getByTestId("current-series")).toBeInTheDocument();
    expect(screen.queryByTestId("previous-series")).not.toBeInTheDocument();
  });

  it("hides previous series when previous data is not provided", () => {
    render(<SpiderChart current={axes} compare score={82} grade="B" />);
    expect(screen.queryByTestId("previous-series")).not.toBeInTheDocument();
  });

  it("renders center label with grade and score", () => {
    render(<SpiderChart current={axes} score={91} grade="A" />);
    expect(screen.getByText("A · 91/100")).toBeInTheDocument();
  });

  it("without an overall score, draws the domains and no label in the center", () => {
    render(<SpiderChart current={axes} score={null} grade={null} />);
    expect(screen.getByTestId("current-series")).toBeInTheDocument();
    expect(screen.queryByText(/·/)).toBeNull();
  });

  // 15 of 16 domains: two labels share the bottom, and their names ran together.
  it("with an odd number of axes, keeps the two bottom labels on separate lines", () => {
    const [lowest, next] = spiderPoints(axes.slice(0, 15))
      .map((point) => point.labelY)
      .sort((a, b) => b - a);
    expect(lowest - next).toBeGreaterThanOrEqual(10);
  });
});
