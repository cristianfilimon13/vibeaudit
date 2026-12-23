import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  GradeHeadline,
  buildGradeHeadlineAction,
} from "@/components/redesign/primitives/grade-headline";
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

describe("buildGradeHeadlineAction", () => {
  it("prioritizes critical findings in the action string", () => {
    expect(buildGradeHeadlineAction({ CRITICAL: 1, HIGH: 3 }, "COMPLETED")).toBe(
      "1 critical finding to fix before you ship.",
    );
  });

  it("falls back cleanly when counts are missing", () => {
    expect(buildGradeHeadlineAction(null, "COMPLETED")).toBe(
      "Check findings to see where to start.",
    );
  });

  it("shows the all-clear state when every severity count is zero", () => {
    expect(
      buildGradeHeadlineAction(
        { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
        "COMPLETED",
      ),
    ).toBe("Clean bill of health — nothing left to fix.");
  });

  // Zero findings on an unfinished run means "nothing found yet", not "all
  // clear". The all-clear line needs a COMPLETED run.
  const ZERO = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

  it.each(["PREPARING_CLONE", "PENDING", "RUNNING", "REFINING"] as const)(
    "shows the in-progress line for a %s run with no findings yet",
    (status) => {
      expect(buildGradeHeadlineAction(ZERO, status)).toBe(
        "Check-up in progress — findings show up as each area finishes.",
      );
    },
  );

  it.each(["FAILED", "CANCELED"] as const)(
    "shows the stopped line for a %s run with no findings",
    (status) => {
      expect(buildGradeHeadlineAction(ZERO, status)).toBe(
        "This check-up stopped before any findings came in.",
      );
    },
  );

  it("keeps the live count line on an unfinished run that has findings", () => {
    expect(buildGradeHeadlineAction({ ...ZERO, CRITICAL: 1 }, "RUNNING")).toBe(
      "1 critical finding to fix before you ship.",
    );
  });
});

describe("GradeHeadline", () => {
  it("renders the grade, action clause, and cleanup effort", () => {
    render(
      <GradeHeadline
        grade="E"
        cleanupEffort="S"
        counts={{ CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 }}
        runStatus="COMPLETED"
        coverage={COMPLETE}
      />,
    );

    expect(screen.getByText("E")).toBeInTheDocument();
    expect(
      screen.getByText("1 critical finding to fix before you ship."),
    ).toBeInTheDocument();
    expect(screen.getByText("Cleanup")).toBeInTheDocument();
    expect(screen.getByText("S")).toHaveAttribute("data-effort", "S");
  });

  it("degrades gracefully when effort is unknown", () => {
    render(
      <GradeHeadline
        grade="B"
        cleanupEffort={null}
        counts={undefined}
        runStatus="COMPLETED"
        coverage={COMPLETE}
      />,
    );

    expect(screen.getByText("Check findings to see where to start.")).toBeInTheDocument();
    expect(screen.getByText("—")).toHaveAttribute("data-effort", "unknown");
  });

  const CLEAN = "Clean bill of health — nothing left to fix.";
  const ZERO = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

  it("keeps the all-clear line for a run whose every domain was audited", () => {
    render(
      <GradeHeadline
        grade="A"
        cleanupEffort="XS"
        counts={ZERO}
        runStatus="COMPLETED"
        coverage={COMPLETE}
      />,
    );

    expect(screen.getByText(CLEAN)).toBeInTheDocument();
  });

  // The grade is the one an old payload could still carry: it must not show either.
  it("shows the coverage in the place of the grade and the effort on a partial run", () => {
    render(
      <GradeHeadline
        grade="A"
        cleanupEffort="XS"
        counts={ZERO}
        runStatus="COMPLETED"
        coverage={PARTIAL}
      />,
    );

    expect(
      screen.getByText("Partial audit · 15 of 16 domains audited. DevOps failed."),
    ).toBeInTheDocument();
    expect(screen.getByText("No findings in the domains that were audited.")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /^grade/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Cleanup")).not.toBeInTheDocument();
    expect(screen.queryByText(CLEAN)).not.toBeInTheDocument();
  });

  it("still says what to fix first on a partial run", () => {
    render(
      <GradeHeadline
        grade={null}
        cleanupEffort={null}
        counts={{ ...ZERO, CRITICAL: 2 }}
        runStatus="COMPLETED"
        coverage={PARTIAL}
      />,
    );

    expect(screen.getByText("2 critical findings to fix before you ship.")).toBeInTheDocument();
  });

  it("never says all-clear when the coverage is unknown", () => {
    render(
      <GradeHeadline
        grade={null}
        cleanupEffort={null}
        counts={ZERO}
        runStatus="COMPLETED"
        coverage={null}
      />,
    );

    expect(screen.queryByText(CLEAN)).not.toBeInTheDocument();
  });
});
