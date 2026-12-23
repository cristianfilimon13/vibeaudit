import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SidebarProject } from "@/lib/redesign/sidebar-types";

vi.mock("@/components/active-runs/project-running-badge", () => ({
  ProjectRunningBadge: () => null,
}));

import { SidebarProjects } from "@/components/redesign/chrome/sidebar-projects";

function project(severityCounts: SidebarProject["severityCounts"]): SidebarProject {
  return {
    id: "p-1",
    name: "Alpha API",
    href: "/projects/alpha",
    coverage: null,
    grade: "C",
    findingCount: 6,
    severityCounts,
  };
}

// A11y H-04: the row's severity bar had no legend, only "N findings".
describe("SidebarProjects, severity legend", () => {
  it("shows the non-zero graded counts as text, hidden from screen readers", () => {
    render(
      <SidebarProjects
        query=""
        projects={[project({ critical: 2, high: 3, medium: 1, low: 0, info: 0 })]}
      />
    );

    const legend = screen.getByText("C2 H3 M1");
    expect(legend).toHaveAttribute("aria-hidden", "true");
    expect(legend).toHaveClass("font-mono");
  });

  it("leaves a zero severity out of the legend", () => {
    render(<SidebarProjects query="" projects={[project({ critical: 0, high: 0, low: 4 })]} />);

    expect(screen.getByText("L4")).toBeInTheDocument();
    expect(screen.queryByText(/C0|H0|M0/)).not.toBeInTheDocument();
  });

  it("keeps the bar's full sentence for screen readers", () => {
    render(
      <SidebarProjects query="" projects={[project({ critical: 2, high: 3, medium: 1 })]} />
    );

    expect(
      screen.getByText("2 critical findings, 3 high findings, 1 medium finding")
    ).toHaveClass("sr-only");
  });

  it("shows no legend for a project without graded findings", () => {
    render(<SidebarProjects query="" projects={[project({ info: 2 })]} />);

    expect(screen.queryByText(/^[CHML]\d/)).not.toBeInTheDocument();
  });

  it("keeps the legend on one line", () => {
    render(<SidebarProjects query="" projects={[project({ critical: 12, high: 13, medium: 14, low: 15 })]} />);

    expect(screen.getByText("C12 H13 M14 L15")).toHaveClass("whitespace-nowrap");
  });
});
