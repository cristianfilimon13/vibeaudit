import { act, render, screen, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DomainAuditState } from "@/components/redesign/primitives/domain-audit-state";
import type { AuditOneProgress } from "@/lib/audit/audit-one-phases";

describe("DomainAuditState", () => {
  it("renders a spinner + label on running, with no retry button", () => {
    render(
      <DomainAuditState phase="running" domainLabel="Security" onRetry={() => {}} />
    );

    expect(screen.getByText("Auditing Security…")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /re-audit domain/i })
    ).not.toBeInTheDocument();
  });

  it("renders the empty state with a working re-audit CTA", () => {
    const onRetry = vi.fn();
    render(
      <DomainAuditState phase="empty" domainLabel="Security" onRetry={onRetry} />
    );

    expect(
      screen.getByText(/hasn't been audited in this run/i)
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /re-audit domain/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders the failed state with the real error message + retry", () => {
    const onRetry = vi.fn();
    render(
      <DomainAuditState
        phase="failed"
        domainLabel="Security"
        error="Insufficient credits: add funds to your Anthropic account."
        onRetry={onRetry}
      />
    );

    expect(screen.getByText(/Audit failed for Security/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Insufficient credits/i)
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /re-audit domain/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("disables the retry button when retryDisabled is set", () => {
    render(
      <DomainAuditState
        phase="empty"
        domainLabel="Security"
        onRetry={() => {}}
        retryDisabled
      />
    );

    expect(screen.getByRole("button", { name: /re-audit domain/i })).toBeDisabled();
  });
});

// A single-domain re-audit reports its phase and elapsed time through the
// audit-one lock. A run-all audit has no lock, so it gets no progress.
describe("DomainAuditState — re-audit progress", () => {
  const NOW = 1_000_000;
  const progress = (over: Partial<AuditOneProgress> = {}): AuditOneProgress => ({
    startedAtMs: NOW - 134_000,
    phase: "auditing",
    phaseStartedAtMs: NOW - 60_000,
    ...over,
  });
  const renderRunning = (props: Partial<React.ComponentProps<typeof DomainAuditState>> = {}) =>
    render(
      <DomainAuditState
        phase="running"
        domainLabel="Accessibility"
        onRetry={() => {}}
        progress={progress()}
        {...props}
      />
    );

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the elapsed time and ticks it every second", () => {
    renderRunning();

    expect(screen.getByText("2:14")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText("2:15")).toBeInTheDocument();
  });

  it("shows hours past the first hour", () => {
    renderRunning({ progress: progress({ startedAtMs: NOW - 3_725_000 }) });

    expect(screen.getByText("1:02:05")).toBeInTheDocument();
  });

  it("marks the steps before the current one done and the rest pending", () => {
    renderRunning({ progress: progress({ phase: "checking" }) });

    const list = screen.getByRole("list", { name: "Re-audit steps" });
    const steps = within(list).getAllByRole("listitem");
    expect(steps.map((step) => step.getAttribute("data-state"))).toEqual([
      "done",
      "done",
      "active",
      "pending",
      "pending",
    ]);
    expect(within(steps[0]).getByText("Preparing code")).toBeInTheDocument();
    expect(within(steps[1]).getByText("Auditing")).toBeInTheDocument();
    expect(within(steps[2]).getByText("Checking findings")).toBeInTheDocument();
    expect(within(steps[3]).getByText("Matching findings")).toBeInTheDocument();
    expect(within(steps[4]).getByText("Scoring")).toBeInTheDocument();
  });

  it.each([
    ["auditing", "Step 2 of 5: Auditing"],
    ["matching", "Step 4 of 5: Matching findings"],
  ] as const)("announces the %s step to screen readers", (phase, announcement) => {
    renderRunning({ progress: progress({ phase }) });

    expect(screen.getByText(announcement)).toBeInTheDocument();
  });

  it("shows last time's engine time on the Auditing step", () => {
    renderRunning({ lastDurationMs: 240_000 });

    const steps = within(screen.getByRole("list", { name: "Re-audit steps" })).getAllByRole(
      "listitem"
    );
    expect(within(steps[1]).getByText("last time ~4 min")).toBeInTheDocument();
  });

  it("says the step takes longer than last time once it passes the estimate", () => {
    renderRunning({
      progress: progress({ phaseStartedAtMs: NOW - 239_000 }),
      lastDurationMs: 240_000,
    });
    expect(screen.getByText("last time ~4 min")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(screen.getByText("taking longer than last time (~4 min)")).toBeInTheDocument();
    expect(screen.queryByText("last time ~4 min")).not.toBeInTheDocument();
  });

  it("drops the estimate once the Auditing step is done", () => {
    renderRunning({ progress: progress({ phase: "scoring" }), lastDurationMs: 240_000 });

    expect(screen.queryByText(/last time/)).not.toBeInTheDocument();
  });

  it("shows no estimate without a last duration", () => {
    renderRunning({ lastDurationMs: null });

    expect(screen.queryByText(/last time/)).not.toBeInTheDocument();
  });

  it("says the job waits for a free worker before its first phase", () => {
    renderRunning({ progress: progress({ phase: null, phaseStartedAtMs: null }) });

    expect(screen.getByText("Waiting for a free worker…")).toBeInTheDocument();
    const steps = within(screen.getByRole("list", { name: "Re-audit steps" })).getAllByRole(
      "listitem"
    );
    expect(steps.every((step) => step.getAttribute("data-state") === "pending")).toBe(true);
  });

  it("keeps the plain running copy without progress (run-all)", () => {
    renderRunning({ progress: null });

    expect(screen.getByText(/usually takes a couple of minutes/)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Re-audit steps" })).not.toBeInTheDocument();
  });
});
