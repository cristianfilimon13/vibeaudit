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
    resolveRunId: (slug: string) => slug,
    resolveRunSlug: (id: string) => id,
  }),
}));

vi.mock("@/components/redesign/primitives/section", () => ({
  Section: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/redesign/primitives/compare-summary-tile", () => ({
  CompareSummaryTile: () => <div />,
}));

vi.mock("@/components/redesign/primitives/compare-diff-table", () => ({
  CompareDiffTable: () => <div />,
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

function mockPayload(classification: "lineage" | "legacy" | undefined) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      currentRun: { id: "run-a", overallGrade: "B", completedAt: null, gradingModel: "ceiling_v1" },
      previousRun: { id: "run-b", overallGrade: "C", completedAt: null, gradingModel: "ceiling_v1" },
      refinementStatus: { current: "COMPLETED", previous: "COMPLETED" },
      ...(classification ? { classification } : {}),
      gradeChanges: [],
      summary: { newCount: 0, resolvedCount: 0, carriedCount: classification === "lineage" ? 2 : null },
    }),
  }) as unknown as typeof fetch;
}

const NOTE = /compared by title/i;

describe("compare legacy classification note", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runASlug: "run-a", runBSlug: "run-b" });
  });

  it("shows the title-comparison note for a legacy-classified comparison", async () => {
    mockPayload("legacy");
    render(<CompareDiffPage />);
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
  });

  it("hides the note for a lineage-classified comparison", async () => {
    mockPayload("lineage");
    render(<CompareDiffPage />);
    // Wait for the page to render (grade pills appear once payload resolves).
    expect(await screen.findByText("Change range")).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});
