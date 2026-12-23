import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CostSummary, type CostSummaryData } from "@/components/audit/cost-summary";
import type { RunCoverage } from "@/lib/audit/coverage-message";

const baseSummary: CostSummaryData = {
  actualCostUsd: 0.97,
  actualCostMode: "ledger",
  estimatedCostUsd: 1.1,
  estimatedCostLowUsd: 0.8,
  estimatedCostHighUsd: 1.4,
  estimatedTokens: 858_000,
  estimateBasis: "model",
  totalTokens: 120_000,
  durationMs: 180_000,
  domainCount: 13,
  engine: "claude_cli",
};

describe("<CostSummary />", () => {
  it("shows real dollar cost for claude_cli instead of N/A", () => {
    render(<CostSummary summary={baseSummary} />);

    expect(screen.getByText("$0.97")).toBeInTheDocument();
    expect(screen.queryByText(/N\/A \(CLI\)/i)).not.toBeInTheDocument();
  });

  it("shows the estimate-vs-real line when a persisted estimate exists", () => {
    render(<CostSummary summary={baseSummary} />);

    expect(screen.getByText("est $1.10 -> real $0.97")).toBeInTheDocument();
  });

  it("hides the estimate-vs-real line for old runs without an estimate", () => {
    render(
      <CostSummary
        summary={{
          ...baseSummary,
          estimatedCostUsd: null,
          estimatedCostLowUsd: null,
          estimatedCostHighUsd: null,
          estimatedTokens: null,
          estimateBasis: null,
        }}
      />
    );

    expect(screen.queryByText(/est /i)).not.toBeInTheDocument();
    expect(screen.getByText("13 domains")).toBeInTheDocument();
  });

  it("labels BYOK cost as notional usage on the user's key", () => {
    render(
      <CostSummary
        summary={{
          ...baseSummary,
          actualCostMode: "byok_notional",
          actualCostUsd: 0.27,
          engine: "claude_sdk",
        }}
      />
    );

    expect(screen.getByText("$0.27 on your key")).toBeInTheDocument();
    expect(screen.getByText("est $1.10 -> real $0.27 on your key")).toBeInTheDocument();
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });

  it("shows placeholders and no comparison for a completed run with an empty ledger", () => {
    // Partial-failure / empty-ledger edge: run has a persisted estimate but no
    // ApiUsage rows. Must degrade to "--" rather than a misleading $0.00, and
    // drop the est-vs-real line (no real cost to compare against).
    render(
      <CostSummary
        summary={{
          ...baseSummary,
          actualCostMode: "ledger",
          actualCostUsd: null,
          totalTokens: 0,
          engine: "claude_cli",
        }}
      />
    );

    expect(screen.getByText("No usage rows recorded")).toBeInTheDocument();
    expect(screen.getByText("No token usage recorded")).toBeInTheDocument();
    expect(screen.queryByText(/est .* -> real/i)).not.toBeInTheDocument();
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });

  it("shows no dollar cost for codex_cli while keeping token and duration data", () => {
    const { container } = render(
      <CostSummary
        summary={{
          ...baseSummary,
          actualCostMode: "none",
          actualCostUsd: null,
          estimatedCostUsd: null,
          estimatedCostLowUsd: null,
          estimatedCostHighUsd: null,
          totalTokens: 42_000,
          durationMs: 120_000,
          engine: "codex_cli",
        }}
      />
    );

    expect(screen.getByText("No dollar cost for this engine")).toBeInTheDocument();
    expect(screen.getByText("42K")).toBeInTheDocument();
    expect(screen.getByText("2m")).toBeInTheDocument();
    expect(container.textContent).not.toContain("$");
  });

  it("says how far a run went over the estimate and what the estimate used", () => {
    render(
      <CostSummary
        summary={{
          ...baseSummary,
          actualCostUsd: 8.6,
          estimatedCostUsd: 1.1,
          estimatedCostLowUsd: 0.55,
          estimatedCostHighUsd: 1.65,
          estimateBasis: "model",
        }}
      />
    );

    expect(screen.getByText("7.8× the estimate.")).toBeInTheDocument();
    expect(screen.getByText(/The estimate used the model price list/)).toBeInTheDocument();
  });

  it("says a cost inside the band is within the estimate range", () => {
    render(<CostSummary summary={{ ...baseSummary, estimateBasis: "history" }} />);

    expect(screen.getByText("Within the estimate range.")).toBeInTheDocument();
    expect(screen.getByText(/last completed runs of this project/)).toBeInTheDocument();
  });

  describe("domains of the run", () => {
    const coverage: RunCoverage = {
      basis: "plan", planned: 16, evaluated: 16, notEvaluated: [], complete: true,
    };
    const domainsStat = () => {
      const term = screen.getByText("Domains", { selector: "dt" });
      return Array.from(term.parentElement!.querySelectorAll("dd"), (dd) => dd.textContent);
    };

    it("counts every planned domain, also one with no result", () => {
      render(
        <CostSummary
          summary={{ ...baseSummary, domainCount: 15 }}
          coverage={{
            ...coverage,
            evaluated: 14,
            notEvaluated: [
              { domain: "DEVOPS", outcome: "FAILED" },
              { domain: "TESTING", outcome: "MISSING" },
            ],
            complete: false,
          }}
        />
      );

      expect(domainsStat()).toEqual(["16", "2 not audited"]);
    });

    it("says how many domains a complete run audited", () => {
      render(<CostSummary summary={baseSummary} coverage={coverage} />);

      expect(domainsStat()).toEqual(["16", "16 domains audited"]);
    });

    it("does not say that a run in progress audited every domain", () => {
      render(
        <CostSummary
          summary={{ ...baseSummary, domainCount: 5 }}
          coverage={{ ...coverage, evaluated: 5, complete: false }}
        />
      );

      expect(domainsStat()).toEqual(["16", "5 audited so far"]);
    });

    it("uses the domains with a result when the run has no coverage", () => {
      render(<CostSummary summary={baseSummary} />);

      expect(domainsStat()).toEqual(["13", "13 domains audited"]);
    });
  });
});
