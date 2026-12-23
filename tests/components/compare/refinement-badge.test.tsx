import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUseParams = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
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
    // Compare slugs map 1:1 to run ids in this test fixture.
    resolveRunId: (slug: string) => slug,
    resolveRunSlug: (id: string) => id,
  }),
}));

vi.mock("@/components/redesign/primitives/section", () => ({
  Section: ({
    title,
    children,
  }: {
    title?: string;
    children: React.ReactNode;
  }) => (
    <div>
      {title ? <div>{title}</div> : null}
      {children}
    </div>
  ),
}));

vi.mock("@/components/redesign/primitives/compare-summary-tile", () => ({
  CompareSummaryTile: () => <div />,
}));

vi.mock("@/components/redesign/primitives/compare-diff-table", () => ({
  CompareDiffTable: ({ mixedGradingModel }: { mixedGradingModel?: boolean }) => (
    <div>{mixedGradingModel ? "mixed grading model" : "same grading model"}</div>
  ),
}));

vi.mock("@/components/redesign/primitives/breadcrumb-crumb", () => ({
  BreadcrumbCrumb: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/redesign/primitives/grade-pill", () => ({
  GradePill: ({ grade }: { grade: string | null }) => <div>{grade}</div>,
}));

vi.mock("@/components/redesign/primitives/score-trend", () => ({
  ScoreTrend: () => <div data-testid="score-trend">score trend</div>,
}));

import CompareDiffPage from "@/app/(dashboard)/projects/[projectSlug]/compare/[runASlug]/[runBSlug]/page";

describe("compare refinement badges", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runASlug: "run-a", runBSlug: "run-b" });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        currentRun: {
          id: "run-a",
          overallGrade: "B",
          completedAt: null,
          gradingModel: "ceiling_v1",
        },
        previousRun: {
          id: "run-b",
          overallGrade: "C",
          completedAt: null,
          gradingModel: null,
        },
        refinementStatus: { current: null, previous: "PARTIAL_FAILED" },
        gradeChanges: [],
        summary: { newCount: 0, resolvedCount: 0 },
      }),
    }) as unknown as typeof fetch;
  });

  it("hides the trend graph and shows the mixed-model disclaimer", async () => {
    render(<CompareDiffPage />);

    expect(await screen.findByText("mixed grading model")).toBeInTheDocument();
    expect(screen.getAllByText(/grading scale changed between these runs/i)).toHaveLength(2);
    expect(
      screen.getByText(/trend is hidden because the grading scale changed/i),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("score-trend")).not.toBeInTheDocument();
  });
});
