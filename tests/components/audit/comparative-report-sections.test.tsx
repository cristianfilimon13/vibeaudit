import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ComparativeReportSections } from "@/components/audit/comparative-report-sections";

describe("ComparativeReportSections", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders only the summary tiles from comparisonSummary", () => {
    render(
      <ComparativeReportSections
        comparisonSummary={{ resolvedCount: 2, carriedCount: 3, newCount: 4 }}
      />
    );

    expect(screen.getByText("Resolved since last")).toBeInTheDocument();
    expect(screen.getByText("Still present")).toBeInTheDocument();
    expect(screen.getByText("New this run")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
  });

  it("does not fetch or render old aggregate sections", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    render(
      <ComparativeReportSections
        comparisonSummary={{ resolvedCount: 1, carriedCount: 1, newCount: 1 }}
      />
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: /Resolved since last run/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Still present/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /New this run/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Accepted risks/ })).toBeNull();
  });

  it("does not expose triage or re-check controls", () => {
    render(
      <ComparativeReportSections
        comparisonSummary={{ resolvedCount: 1, carriedCount: 1, newCount: 1 }}
      />
    );

    expect(screen.queryByRole("button", { name: /mark as resolved/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /false positive/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /verify fix/i })).toBeNull();
  });
});
