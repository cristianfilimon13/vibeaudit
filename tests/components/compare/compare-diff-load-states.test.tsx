import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A11y M-03 (2026-11-28 audit): a failed compare request left the bare
// skeleton on screen for good, and the skeleton said nothing to a screen
// reader.

vi.mock("next/navigation", () => ({
  useParams: () => ({ runASlug: "run-a", runBSlug: "run-b" }),
  notFound: () => {
    throw new Error("notFound");
  },
}));

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: vi.fn() }),
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "p1",
    projectSlug: "p1",
    resolveRunId: (slug: string) => slug,
    resolveRunSlug: (id: string) => id,
  }),
}));

vi.mock("@/components/redesign/primitives/score-trend", () => ({
  ScoreTrend: () => <div />,
}));

import CompareDiffPage from "@/app/(dashboard)/projects/[projectSlug]/compare/[runASlug]/[runBSlug]/page";

const coverage = { basis: "plan", planned: 1, evaluated: 1, notEvaluated: [], complete: true };

const payload = {
  currentRun: {
    id: "run-a",
    overallGrade: "B",
    coverage,
    completedAt: null,
    gradingModel: "ceiling_v1",
  },
  previousRun: {
    id: "run-b",
    overallGrade: "C",
    coverage,
    completedAt: null,
    gradingModel: "ceiling_v1",
  },
  refinementStatus: { current: "COMPLETED", previous: "COMPLETED" },
  classification: "lineage",
  gradeChanges: [],
  summary: { newCount: 0, resolvedCount: 0, carriedCount: 0 },
};

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("compare diff page load states", () => {
  it("announces the loading state", () => {
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    render(<CompareDiffPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading comparison");
  });

  it("shows an alert with Retry when the request fails", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    render(<CompareDiffPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load this comparison.");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows the alert when the network call rejects", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<CompareDiffPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load this comparison.");
  });

  it("loads the comparison again on Retry", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("{}", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    render(<CompareDiffPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("link", { name: "Change range" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
