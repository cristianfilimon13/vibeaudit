import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The project cap renews every 30 days from the project's creation date, so
// the UI calls it the "30-day cap". "Monthly" names a calendar month, and
// "rolling" a sliding window; neither is what the cap does.

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { RunConfirmDialog, type RunEstimate } from "@/components/audit/run-confirm-dialog";
import { ApiBudgetCard } from "@/components/projects/api-budget-card";

const WRONG_WINDOW = /\bmonthly\b|\brolling\b/i;

const DOLLAR_ESTIMATE: RunEstimate = {
  usdLow: 1,
  usdHigh: 2,
  usdEstimate: 1.5,
  estimatedTokens: 50_000,
  basis: "model",
  isFirstRun: true,
};

function mockFetchJson(body: unknown) {
  global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => body });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the project cap is called a 30-day cap", () => {
  it.each([
    [5, "30-day cap: $5.00."],
    [null, "The 30-day cap applies before the run starts."],
  ])("the run dialog names the cap (effectiveCapUsd=%j)", (effectiveCapUsd, text) => {
    render(
      <RunConfirmDialog
        open
        onOpenChange={() => {}}
        estimate={DOLLAR_ESTIMATE}
        onConfirm={() => {}}
        effectiveCapUsd={effectiveCapUsd}
      />
    );

    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByRole("dialog").textContent).not.toMatch(WRONG_WINDOW);
  });

  it("the budget card names the cycle and the cap field", async () => {
    mockFetchJson({
      currentSpend: 1,
      effectiveCap: 10,
      monthlyUsdCap: 10,
      cycleStart: "2026-11-01T00:00:00.000Z",
      cycleEnd: "2026-12-01T00:00:00.000Z",
      percent: 10,
      breakdown: [],
      capAlertThreshold: 80,
      override: null,
    });

    const { container } = render(<ApiBudgetCard projectId="p1" />);

    expect(await screen.findByText(/^30-day cycle:/)).toBeInTheDocument();
    expect(screen.getByLabelText("30-day cap (USD)")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(WRONG_WINDOW);
  });

  it("the budget card explains a project with no cap", async () => {
    mockFetchJson({
      currentSpend: 3,
      effectiveCap: null,
      monthlyUsdCap: null,
      cycleStart: "2026-11-01T00:00:00.000Z",
      cycleEnd: "2026-12-01T00:00:00.000Z",
      percent: 0,
      breakdown: [],
      capAlertThreshold: 80,
      override: null,
    });

    const { container } = render(<ApiBudgetCard projectId="p1" />);

    expect(await screen.findByText(/This project has no 30-day cap\./)).toBeInTheDocument();
    expect(container.textContent).toContain("Set one below to stop runs on the instance key at an amount.");
    expect(container.textContent).not.toMatch(/platform key/i);
  });

  // [Bug] CLI runs fill the API spend ledger: a CLI audit costs $0 on the
  // ledger, so the card says why the spend stays at zero.
  it.each([
    ["claude_cli", "Claude CLI"],
    ["codex_cli", "Codex CLI"],
  ])("the budget card says %s runs add tokens, not dollars", async (engine, label) => {
    mockFetchJson({
      currentSpend: 0,
      effectiveCap: 10,
      monthlyUsdCap: 10,
      cycleStart: "2026-11-01T00:00:00.000Z",
      cycleEnd: "2026-12-01T00:00:00.000Z",
      percent: 0,
      breakdown: [{ kind: "AUDIT", cost: 0, tokens: 51_000, callCount: 1 }],
      capAlertThreshold: 80,
      override: null,
      engine,
    });

    render(<ApiBudgetCard projectId="p1" />);

    expect(
      await screen.findByText(
        `Audits on the ${label} use your subscription. They add tokens here, not dollars, and the 30-day cap never stops them.`
      )
    ).toBeInTheDocument();
  });

  it("the budget card says nothing about a subscription on an API engine", async () => {
    mockFetchJson({
      currentSpend: 1,
      effectiveCap: 10,
      monthlyUsdCap: 10,
      cycleStart: "2026-11-01T00:00:00.000Z",
      cycleEnd: "2026-12-01T00:00:00.000Z",
      percent: 10,
      breakdown: [],
      capAlertThreshold: 80,
      override: null,
      engine: "claude_api",
    });

    render(<ApiBudgetCard projectId="p1" />);

    expect(await screen.findByText(/^30-day cycle:/)).toBeInTheDocument();
    expect(screen.queryByText(/use your subscription/)).not.toBeInTheDocument();
  });

  it("the budget card says nothing about a missing cap when the project has one", async () => {
    mockFetchJson({
      currentSpend: 1,
      effectiveCap: 10,
      monthlyUsdCap: 10,
      cycleStart: "2026-11-01T00:00:00.000Z",
      cycleEnd: "2026-12-01T00:00:00.000Z",
      percent: 10,
      breakdown: [],
      capAlertThreshold: 80,
      override: null,
    });

    render(<ApiBudgetCard projectId="p1" />);

    expect(await screen.findByText(/^30-day cycle:/)).toBeInTheDocument();
    expect(screen.queryByText(/has no 30-day cap/)).not.toBeInTheDocument();
  });
});
