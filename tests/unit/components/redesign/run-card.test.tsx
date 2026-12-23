import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RunCard, type RunCardData } from "@/components/redesign/primitives/run-card";
import type { RunCoverage } from "@/lib/audit/coverage-message";

const baseRun: RunCardData = {
  id: "run_1",
  runNumber: 14,
  date: "2025-12-20T00:00:00.000Z",
  grade: "B",
  score: 82,
  findings: 12,
  duration: "3m 24s",
  severityCounts: { info: 1, low: 2, medium: 3, high: 4, critical: 2 },
};

describe("RunCard", () => {
  it("formats the date in Romanian and includes the run number", () => {
    render(<RunCard run={baseRun} />);
    expect(screen.getByText(/Run #14 · 20 dec 2025/)).toBeInTheDocument();
  });

  it("shows finding count, duration, and score line", () => {
    render(<RunCard run={baseRun} />);
    expect(screen.getByText(/12 findings · 3m 24s · 82\/100/)).toBeInTheDocument();
  });

  it("renders CURRENT badge only when run.current is true", () => {
    const { rerender } = render(<RunCard run={baseRun} />);
    expect(screen.queryByText("CURRENT")).not.toBeInTheDocument();
    rerender(<RunCard run={{ ...baseRun, current: true }} />);
    expect(screen.getByText("CURRENT")).toBeInTheDocument();
  });

  it("falls back to 'duration pending' when duration is missing", () => {
    render(<RunCard run={{ ...baseRun, duration: undefined }} />);
    expect(screen.getByText(/duration pending/)).toBeInTheDocument();
  });

  it("calls onSelect with the run on click", () => {
    const onSelect = vi.fn();
    render(<RunCard run={baseRun} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button"));
    expect(onSelect).toHaveBeenCalledWith(baseRun);
  });

  it("applies selected border when selected is true", () => {
    const { container } = render(<RunCard run={baseRun} selected />);
    expect((container.firstChild as HTMLElement).className).toContain("border-amber-500");
  });

  // A11y M-02: the selection changed only the classes.
  it.each([
    [true, "true"],
    [false, "false"],
  ])("exposes selected=%s as aria-pressed=%s", (selected, pressed) => {
    render(<RunCard run={baseRun} selected={selected} />);

    expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", pressed);
  });

  it("reads as not pressed when selected is left out", () => {
    render(<RunCard run={baseRun} />);

    expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "false");
  });

  it("shows the code of the run, and the note only off the main branch", () => {
    const { rerender } = render(<RunCard run={{ ...baseRun, source: "main@0123456" }} />);
    expect(screen.getByText("main@0123456")).toBeInTheDocument();

    rerender(<RunCard run={{ ...baseRun, source: "fix/auth@0123456", offMain: true }} />);
    expect(screen.getByText("fix/auth@0123456 · not on main")).toBeInTheDocument();

    rerender(<RunCard run={baseRun} />);
    expect(screen.queryByText(/@0123456|not on main/)).not.toBeInTheDocument();
  });

  describe("partial run", () => {
    const partial: RunCoverage = {
      basis: "plan",
      planned: 3,
      evaluated: 2,
      notEvaluated: [{ domain: "SECURITY", outcome: "FAILED" }],
      complete: false,
    };
    const partialRun: RunCardData = { ...baseRun, grade: null, score: null, coverage: partial };

    // An old payload can still carry the stored grade and score.
    it.each([
      ["no grade", partialRun],
      ["a stored grade", { ...baseRun, coverage: partial }],
    ])("shows the coverage message in place of the grade and the score, with %s", (_label, run) => {
      render(<RunCard run={run} />);

      const card = screen.getByRole("button");
      expect(card).toHaveTextContent("Partial audit · 2 of 3 domains audited. Security failed.");
      expect(card).toHaveTextContent("12 findings");
      expect(card).not.toHaveTextContent("/100");
      expect(screen.queryByRole("img", { name: /^grade/i })).toBeNull();
      // The card is one button, so the message has no links in it.
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
    });

    it("does not read as a clean audit when it has no findings", () => {
      render(<RunCard run={{ ...partialRun, findings: 0, severityCounts: {} }} />);

      expect(screen.getByRole("button")).not.toHaveTextContent(/0 findings|0 critical/);
    });

    it("shows no message for a complete run", () => {
      render(
        <RunCard
          run={{ ...baseRun, coverage: { ...partial, evaluated: 3, notEvaluated: [], complete: true } }}
        />
      );

      expect(screen.getByRole("button")).toHaveTextContent("82/100");
      expect(screen.queryByText(/Partial audit/)).not.toBeInTheDocument();
    });
  });

  it("leaves the severity counts out when the caller has none", () => {
    render(<RunCard run={{ ...baseRun, severityCounts: undefined }} />);

    expect(screen.getByRole("button")).toHaveTextContent("12 findings");
    expect(screen.getByRole("button")).not.toHaveTextContent("critical");
  });
});
