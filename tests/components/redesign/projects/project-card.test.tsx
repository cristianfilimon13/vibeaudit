import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/active-runs/project-running-badge", () => ({
  ProjectRunningBadge: () => null,
}));

import { EFFORT_HELP_TEXT } from "@/components/redesign/primitives/effort-badge";
import {
  RedesignProjectCard,
  type RedesignProjectCardData,
} from "@/components/redesign/projects/project-card";

// No invented numbers. The NEW card on /projects sits one click
// before the empty-project hero, so it states the duration the same way.

const NEW_PROJECT: RedesignProjectCardData = {
  id: "p-1",
  slug: "alpha-app",
  name: "Alpha App",
  repoPath: "acme/alpha-app",
  branch: "main",
  grade: null,
  findingCount: 0,
  severityCounts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  isNew: true,
};

describe("RedesignProjectCard, NEW project", () => {
  it("names no typical run duration, only what it depends on", () => {
    render(<RedesignProjectCard project={NEW_PROJECT} />);

    expect(screen.getByText("NEW")).toBeInTheDocument();
    expect(
      screen.getByText("Its duration depends on the repo size and the engine.")
    ).toBeInTheDocument();
    expect(screen.queryByText(/~?\d+\s*h\b/)).not.toBeInTheDocument();
    expect(screen.queryByText(/typical/i)).not.toBeInTheDocument();
  });
});

const AUDITED_PROJECT: RedesignProjectCardData = {
  id: "p-2",
  slug: "billing-api",
  name: "Billing API",
  repoPath: "acme/billing-api",
  branch: "main",
  grade: "C",
  cleanupEffort: "M",
  score: 71,
  lastCompletedAt: "2026-11-22T10:00:00.000Z",
  findingCount: 50,
  severityCounts: { critical: 2, high: 6, medium: 21, low: 18, info: 3 },
};

describe("RedesignProjectCard, audited project", () => {
  it("puts the grade left of the name and the effort right, in the same box", () => {
    render(<RedesignProjectCard project={AUDITED_PROJECT} />);

    const grade = screen.getByLabelText("Grade C");
    const name = screen.getByText("Billing API");
    const effort = screen.getByLabelText("Cleanup effort M");
    expect(grade.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(name.compareDocumentPosition(effort) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(grade).toHaveClass("h-8", "w-8");
    expect(effort).toHaveClass("h-8", "w-8");
  });

  it("captions the effort and explains it on hover", () => {
    render(<RedesignProjectCard project={AUDITED_PROJECT} />);

    const caption = screen.getByText("Effort");
    expect(caption.parentElement).toHaveAttribute("title", EFFORT_HELP_TEXT);
  });

  // The card is one link, so the help cannot be a focusable tooltip.
  // It reads as text inside the link instead.
  it("reads the effort explanation to a screen reader", () => {
    render(<RedesignProjectCard project={AUDITED_PROJECT} />);

    const note = screen.getByText(`. ${EFFORT_HELP_TEXT}`);
    expect(note).toHaveClass("sr-only");
    expect(note.closest("a")).not.toBeNull();
  });

  it("shows the graded breakdown, not a findings total", () => {
    render(<RedesignProjectCard project={AUDITED_PROJECT} />);

    expect(screen.getByTestId("severity-mini-breakdown")).toBeInTheDocument();
    expect(screen.getByText("graded · 3 info")).toBeInTheDocument();
    expect(screen.queryByText(/\b50 findings\b/)).not.toBeInTheDocument();
  });

  it("states the critical count in the footer, green at 0", () => {
    const { rerender } = render(<RedesignProjectCard project={AUDITED_PROJECT} />);
    expect(screen.getByText("2 critical")).not.toHaveClass("text-grade-a");

    rerender(
      <RedesignProjectCard
        project={{ ...AUDITED_PROJECT, severityCounts: { high: 1, low: 4 } }}
      />
    );
    expect(screen.getByText("0 critical")).toHaveClass("text-grade-a");
  });
});

describe("RedesignProjectCard, only runs off the main branch", () => {
  it("shows no counts and says why there is no grade", () => {
    render(
      <RedesignProjectCard
        project={{
          ...AUDITED_PROJECT,
          grade: null,
          cleanupEffort: null,
          score: null,
          lastCompletedAt: null,
          findingCount: 0,
          severityCounts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
          hasOnlyOffMainRuns: true,
        }}
      />
    );

    expect(
      screen.getByText("No grade yet. Runs started off the main branch do not count.")
    ).toBeInTheDocument();
    expect(screen.queryByText(/critical/)).not.toBeInTheDocument();
  });

  // The card has no run list, so it cannot tell runs on another branch from runs
  // on a branch that became the main branch later. Neither counts, and the card
  // must not claim that the branch it shows has no completed run.
  it("does not claim that the branch it shows has no completed run", () => {
    render(
      <RedesignProjectCard
        project={{
          ...AUDITED_PROJECT,
          branch: "fix/auth",
          grade: null,
          cleanupEffort: null,
          score: null,
          lastCompletedAt: null,
          findingCount: 0,
          severityCounts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
          hasOnlyOffMainRuns: true,
        }}
      />
    );

    expect(screen.queryByText(/none is complete/)).not.toBeInTheDocument();
    expect(
      screen.getByText("No grade yet. Runs started off the main branch do not count.")
    ).toBeInTheDocument();
  });
});
