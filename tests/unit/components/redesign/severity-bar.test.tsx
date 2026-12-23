import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BigSeverityBar } from "@/components/redesign/primitives/severity-bar";

describe("BigSeverityBar", () => {
  it("renders empty counts gracefully without per-severity segments", () => {
    const { container } = render(<BigSeverityBar counts={{}} showLegend />);
    expect(screen.getByTestId("severity-bar")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-severity]")).toHaveLength(0);
  });

  it("renders only segments for buckets with non-zero counts", () => {
    const { container } = render(<BigSeverityBar counts={{ info: 1, critical: 1 }} />);
    const segments = container.querySelectorAll("[data-severity]");
    expect(segments).toHaveLength(1);
    const severities = Array.from(segments).map((el) => el.getAttribute("data-severity"));
    expect(severities).toEqual(["critical"]);
    expect(screen.getByTestId("severity-info-chip")).toHaveTextContent("1 info");
  });

  it("shows the 4-cell legend when showLegend is true", () => {
    render(<BigSeverityBar counts={{ info: 1, critical: 1 }} showLegend />);
    for (const label of ["Low", "Medium", "High", "Critical"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.queryByText("Info")).not.toBeInTheDocument();
  });

  it("hides the legend by default", () => {
    render(<BigSeverityBar counts={{ info: 1, critical: 1 }} />);
    expect(screen.queryByText("Info")).not.toBeInTheDocument();
  });

  it("applies hero height when height is 16", () => {
    const { rerender } = render(<BigSeverityBar counts={{ info: 1 }} height={11} />);
    expect(screen.getByTestId("severity-bar").className).toContain("h-[11px]");

    rerender(<BigSeverityBar counts={{ info: 1 }} height={16} />);
    expect(screen.getByTestId("severity-bar").className).toContain("h-4");
  });

  it("computes proportional widths for visible segments", () => {
    const { container } = render(<BigSeverityBar counts={{ info: 1, critical: 3, low: 1 }} />);
    const segments = Array.from(container.querySelectorAll<HTMLElement>("[data-severity]"));
    const low = segments.find((el) => el.dataset.severity === "low");
    const critical = segments.find((el) => el.dataset.severity === "critical");
    expect(low?.style.width).toBe("25%");
    expect(critical?.style.width).toBe("75%");
    expect(screen.getByTestId("severity-info-chip")).toHaveTextContent("1 info");
  });

  it("hides the info chip when info count is zero", () => {
    render(<BigSeverityBar counts={{ critical: 1 }} />);
    expect(screen.queryByTestId("severity-info-chip")).not.toBeInTheDocument();
  });
});
