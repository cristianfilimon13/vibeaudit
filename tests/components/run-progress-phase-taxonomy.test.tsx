import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RunProgress } from "@/components/audit/run-progress";

// The phase rows come from the run's own plan (`AuditRun.phasePlan`). A run
// without a plan shows the status badge only: any other phase list could group
// the domains differently from the phases the run walked.

describe("RunProgress — phase rows", () => {
  it("renders one row per phase of the run's plan", () => {
    render(
      <RunProgress
        status="RUNNING"
        currentPhase={1}
        phases={[["ARCHITECTURE"], ["SECURITY"]]}
        completedDomains={["ARCHITECTURE"]}
      />
    );

    expect(screen.getAllByText(/^Phase \d+$/)).toHaveLength(2);
    expect(screen.getByText(/Phase 1\/2/)).toBeInTheDocument();
  });

  it("renders a 7-phase plan whole", () => {
    render(
      <RunProgress
        status="COMPLETED"
        currentPhase={7}
        phases={[
          ["ARCHITECTURE"],
          ["SECURITY"],
          ["CODE_QUALITY"],
          ["PERFORMANCE"],
          ["TESTING"],
          ["DEVOPS"],
          ["LOGGING"],
        ]}
      />
    );

    expect(screen.getAllByText(/^Phase \d+$/)).toHaveLength(7);
  });

  it("shows the badge only for a run without a plan", () => {
    render(
      <RunProgress status="COMPLETED" currentPhase={6} completedDomains={["ARCHITECTURE"]} />
    );

    expect(screen.queryAllByText(/^Phase \d+$/)).toHaveLength(0);
    expect(screen.getByText("COMPLETED")).toBeInTheDocument();
  });

  it("shows the badge only for a run with an empty plan", () => {
    render(<RunProgress status="RUNNING" currentPhase={1} phases={[]} />);

    expect(screen.queryAllByText(/^Phase \d+$/)).toHaveLength(0);
    expect(screen.getByText("RUNNING")).toBeInTheDocument();
  });

  it("renders no phase rows (badge only) when currentPhase is not set — backward compat", () => {
    render(
      <RunProgress
        status="PENDING"
        phases={[["ARCHITECTURE"]]}
        completedDomains={["ARCHITECTURE"]}
      />
    );

    expect(screen.queryAllByText(/^Phase \d+$/)).toHaveLength(0);
    expect(screen.getByText("PENDING")).toBeInTheDocument();
  });
});
