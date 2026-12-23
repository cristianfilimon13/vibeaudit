import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RunProgress } from "@/components/audit/run-progress";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { BigSeverityBar } from "@/components/redesign/primitives/severity-bar";
import { SpiderChart } from "@/components/redesign/primitives/spider-chart";

describe("accessibility primitives", () => {
  it("gives grade pills contextual accessible names", () => {
    render(
      <div>
        <GradePill grade="A" />
        <GradePill grade={null} />
      </div>
    );

    expect(screen.getByLabelText("Grade A")).toHaveTextContent("A");
    expect(screen.getByLabelText("Grade unknown")).toHaveTextContent("—");
  });

  it("summarizes severity bars for screen readers, including info findings", () => {
    render(
      <BigSeverityBar
        counts={{ CRITICAL: 2, HIGH: 1, MEDIUM: 0, LOW: 3, INFO: 4 }}
      />
    );

    expect(
      screen.getByText("2 critical findings, 1 high finding, 3 low findings, 4 info findings")
    ).toHaveClass("sr-only");
  });

  it("announces no findings when severity counts are empty", () => {
    render(
      <BigSeverityBar
        counts={{ CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 }}
      />
    );

    expect(screen.getByText("No findings")).toHaveClass("sr-only");
  });

  it("renders a hidden table alternative for spider chart scores and hides the SVG", () => {
    const { container } = render(
      <SpiderChart
        score={82}
        current={[
          { id: "security", label: "Security", score: 90 },
          { id: "accessibility", label: "Accessibility", score: 74 },
        ]}
      />
    );

    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");

    const table = screen.getByRole("table", { name: "Domain score spider chart" });
    expect(within(table).getByRole("columnheader", { name: "Domain" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Score" })).toBeInTheDocument();
    expect(within(table).getByRole("cell", { name: "Security" })).toBeInTheDocument();
    expect(within(table).getByRole("cell", { name: "90/100" })).toBeInTheDocument();
    expect(within(table).getByRole("cell", { name: "Accessibility" })).toBeInTheDocument();
    expect(within(table).getByRole("cell", { name: "74/100" })).toBeInTheDocument();
  });

  it("keeps the spider chart empty state simple when no axes are available", () => {
    const { container } = render(<SpiderChart score={0} current={[]} />);

    expect(screen.getByText("No domain scores yet")).toBeInTheDocument();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
  });

  it("adds screen-reader status words to run progress glyphs", () => {
    const { container } = render(
      <RunProgress
        status="RUNNING"
        currentPhase={2}
        completedDomains={["SECURITY"]}
        failedDomains={["PERFORMANCE"]}
        phases={[["SECURITY"], ["ARCHITECTURE", "PERFORMANCE", "ACCESSIBILITY"]]}
      />
    );

    expect(screen.getByText("done")).toHaveClass("sr-only");
    expect(screen.getByText("failed")).toHaveClass("sr-only");
    expect(screen.getAllByText("running", { selector: ".sr-only" })).toHaveLength(2);

    const hiddenGlyphs = Array.from(container.querySelectorAll("[aria-hidden='true']")).map(
      (node) => node.textContent
    );
    expect(hiddenGlyphs).toEqual(expect.arrayContaining(["✓", "✗", "◷"]));
  });
});
