import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ReauditFailedBanner } from "@/components/redesign/primitives/reaudit-failed-banner";

// A failed single-domain re-audit leaves a result on screen. The banner says
// so: the re-audit failed, why, and where the findings below come from
// (CLAUDE.md "Explain the surprise"). A re-audit can fail before it saves its
// result (the earlier one stays) or after (a later step failed).

const STARTED_AT = new Date(2026, 11, 1, 14, 37, 56).getTime();
const DAY_MS = 86_400_000;

function renderBanner(overrides: Partial<Parameters<typeof ReauditFailedBanner>[0]> = {}) {
  const props = {
    domainLabel: "Accessibility",
    error: "Claude CLI reported an error: Autocompact is thrashing",
    startedAt: STARTED_AT,
    resultSavedAt: STARTED_AT - DAY_MS,
    onRetry: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides,
  };
  render(<ReauditFailedBanner {...props} />);
  return props;
}

describe("ReauditFailedBanner", () => {
  it("announces the failure with its error", () => {
    renderBanner();

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Re-audit failed");
    expect(alert).toHaveTextContent("Claude CLI reported an error: Autocompact is thrashing");
  });

  it("says when the re-audit started and that the findings below are the earlier ones", () => {
    renderBanner();

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "The re-audit of Accessibility you started at 14:37 on 1 Dec did not finish."
    );
    expect(alert).toHaveTextContent("The findings below come from the earlier audit of this domain.");
  });

  it("leaves out the start time when the marker has none", () => {
    renderBanner({ startedAt: null });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "The re-audit of Accessibility did not finish."
    );
  });

  it("says the re-audit saved the findings when it failed in a later step", () => {
    renderBanner({ resultSavedAt: STARTED_AT + 20 * 60_000 });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "The re-audit saved the findings below before it failed. The steps after that may not have run."
    );
    expect(alert).not.toHaveTextContent("earlier audit");
  });

  it("names no source when the re-audit's start is unknown", () => {
    renderBanner({ startedAt: null });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The findings below are the last saved result of this domain.");
    expect(alert).not.toHaveTextContent("earlier audit");
  });

  it("names no source when the result's save time is unknown", () => {
    renderBanner({ resultSavedAt: null });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "The findings below are the last saved result of this domain."
    );
  });

  it("re-audits and dismisses", () => {
    const props = renderBanner();

    fireEvent.click(screen.getByRole("button", { name: "Re-audit" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(props.onRetry).toHaveBeenCalledTimes(1);
    expect(props.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("disables the re-audit button while one cannot start", () => {
    renderBanner({ retryDisabled: true });

    expect(screen.getByRole("button", { name: "Re-audit" })).toBeDisabled();
  });
});
