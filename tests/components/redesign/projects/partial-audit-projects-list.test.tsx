import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/components/active-runs/project-running-badge", () => ({
  ProjectRunningBadge: () => null,
}));

import { SidebarProjects } from "@/components/redesign/chrome/sidebar-projects";
import { SidebarSlotDomains } from "@/components/redesign/chrome/sidebar-slot-domains";
import {
  RedesignProjectCard,
  type RedesignProjectCardData,
} from "@/components/redesign/projects/project-card";
import { ProjectsTable } from "@/components/redesign/projects/projects-table";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import type { SidebarProject } from "@/lib/redesign/sidebar-types";

// A project whose latest completed run is partial has no grade. The projects list
// and the sidebar say how much was audited, and show nothing that reads as clean.

const PARTIAL: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 15,
  notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
  complete: false,
};
const COMPLETE: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 16,
  notEvaluated: [],
  complete: true,
};
const MESSAGE = "Partial audit · 15 of 16 domains audited. DevOps failed.";

const NO_FINDINGS = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };

// The Radix tooltip of the table measures its arrow with ResizeObserver.
beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

function project(
  name: string,
  overrides: Partial<RedesignProjectCardData> = {}
): RedesignProjectCardData {
  return {
    id: name,
    slug: name,
    name,
    repoPath: `acme/${name}`,
    branch: "main",
    coverage: COMPLETE,
    grade: "C",
    cleanupEffort: "M",
    score: 70,
    runsCount: 2,
    lastCompletedAt: "2026-11-20T10:00:00.000Z",
    findingCount: 6,
    severityCounts: { critical: 0, high: 2, medium: 3, low: 1, info: 0 },
    ...overrides,
  };
}

function partialProject(name: string, overrides: Partial<RedesignProjectCardData> = {}) {
  return project(name, {
    coverage: PARTIAL,
    grade: null,
    cleanupEffort: null,
    score: null,
    ...overrides,
  });
}

const gradeNames = (element: HTMLElement) =>
  within(element)
    .queryAllByRole("img", { name: /^grade [a-f]$/i })
    .map((pill) => pill.getAttribute("aria-label"));

describe("RedesignProjectCard, partial run", () => {
  it("shows the coverage message and no grade", () => {
    const { container } = render(<RedesignProjectCard project={partialProject("alpha")} />);

    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    expect(gradeNames(container)).toEqual([]);
    // The card is one link: a link in the message would nest in it.
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("does not say '0 critical', and keeps the findings it has", () => {
    render(<RedesignProjectCard project={partialProject("alpha")} />);

    expect(screen.queryByText(/critical$/)).toBeNull();
    expect(screen.getByTestId("severity-mini-breakdown")).toHaveTextContent("6 graded");
  });

  it("still says how many critical findings it has", () => {
    render(
      <RedesignProjectCard
        project={partialProject("alpha", { severityCounts: { ...NO_FINDINGS, critical: 2 } })}
      />
    );

    expect(screen.getByText("2 critical")).not.toHaveClass("text-grade-a");
  });

  it("without findings, shows no empty summary that would read as clean", () => {
    render(
      <RedesignProjectCard
        project={partialProject("alpha", { findingCount: 0, severityCounts: NO_FINDINGS })}
      />
    );

    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    expect(screen.queryByTestId("severity-mini-breakdown")).toBeNull();
  });

  it("a complete run keeps its grade and '0 critical'", () => {
    const { container } = render(<RedesignProjectCard project={project("beta")} />);

    expect(gradeNames(container)).toEqual(["Grade C"]);
    expect(screen.getByText("0 critical")).toHaveClass("text-grade-a");
    expect(screen.queryByText(/partial audit/i)).toBeNull();
  });
});

describe("ProjectsTable, partial run", () => {
  function row(name: string): HTMLElement {
    return screen
      .getAllByTestId("projects-table-row")
      .find((element) => within(element).queryByText(name) !== null)!;
  }

  const rowNames = () =>
    screen
      .getAllByTestId("projects-table-row")
      .map((element) => within(element).getByRole("link").textContent);

  it("shows the message, the findings, and no grade, effort or score", () => {
    render(
      <ProjectsTable
        projects={[partialProject("alpha", { score: null }), project("beta")]}
        emptyState={null}
      />
    );

    const alpha = row("alpha");
    expect(within(alpha).getByText(MESSAGE)).toBeInTheDocument();
    expect(within(alpha).queryByRole("img")).toBeNull();
    // Grade, effort and score.
    expect(within(alpha).getAllByText("—")).toHaveLength(3);
    expect(within(alpha).getByTestId("severity-mix-total")).toHaveTextContent("6");

    const beta = row("beta");
    expect(gradeNames(beta)).toEqual(["Grade C"]);
    expect(within(beta).getByText("70")).toBeInTheDocument();
    expect(within(beta).queryByText(/partial audit/i)).toBeNull();
  });

  it("without findings, does not say 'No findings'", () => {
    render(
      <ProjectsTable
        projects={[partialProject("alpha", { findingCount: 0, severityCounts: NO_FINDINGS })]}
        emptyState={null}
      />
    );

    expect(within(row("alpha")).getByText(MESSAGE)).toBeInTheDocument();
    expect(within(row("alpha")).queryByText("No findings")).toBeNull();
  });

  it.each(["Score", "Grade"])("sorts a project without a grade after the others by %s", (column) => {
    render(
      <ProjectsTable
        projects={[
          partialProject("alpha"),
          // Worse than the 40 that a missing grade must never count as.
          project("beta", { grade: "F", score: 10 }),
          project("gamma", { grade: "A", score: 95 }),
        ]}
        emptyState={null}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${column}\\b`) }));

    expect(rowNames()).toEqual(["gamma", "beta", "alpha"]);
  });
});

describe("SidebarProjects, partial run", () => {
  function sidebarProject(overrides: Partial<SidebarProject> = {}): SidebarProject {
    return {
      id: "p-1",
      name: "Alpha API",
      href: "/projects/alpha",
      coverage: PARTIAL,
      grade: null,
      cleanupEffort: null,
      findingCount: 6,
      severityCounts: { high: 2, medium: 3, low: 1 },
      ...overrides,
    };
  }

  it("shows the message in the place of the grade and the effort", () => {
    render(<SidebarProjects query="" projects={[sidebarProject()]} />);

    const link = screen.getByRole("link", { name: /Alpha API/ });
    expect(within(link).getByText(MESSAGE)).toBeInTheDocument();
    expect(within(link).queryByRole("img")).toBeNull();
    expect(within(link).getByText("6 findings")).toBeInTheDocument();
    expect(within(link).queryByRole("link")).toBeNull();
  });

  it("without findings, shows no '0 findings'", () => {
    render(
      <SidebarProjects
        query=""
        projects={[sidebarProject({ findingCount: 0, severityCounts: {} })]}
      />
    );

    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText(/findings/i)).toBeNull();
  });

  it("a complete run keeps its grade and effort", () => {
    render(
      <SidebarProjects
        query=""
        projects={[sidebarProject({ coverage: COMPLETE, grade: "B", cleanupEffort: "M" })]}
      />
    );

    expect(screen.getByRole("img", { name: "Grade B" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Cleanup effort M" })).toBeInTheDocument();
    expect(screen.queryByText(/partial audit/i)).toBeNull();
  });
});

describe("SidebarSlotDomains, a domain that was not audited", () => {
  const graded = (id: string, grade: string, score: number) => ({
    id,
    label: id,
    grade,
    score,
    count: 2,
    href: `/d/${id}`,
  });

  it("says 'Not audited' in the place of the grade, with no 0 next to it", () => {
    render(
      <SidebarSlotDomains
        items={[
          { id: "DEVOPS", label: "DevOps", grade: null, score: null, notAudited: true, count: 0, href: "/d/devops" },
        ]}
      />
    );

    const link = screen.getByRole("link", { name: /DevOps/ });
    expect(within(link).getByText("Not audited")).toBeInTheDocument();
    expect(within(link).queryByRole("img")).toBeNull();
    expect(link).not.toHaveTextContent("0");
  });

  it("keeps the count of the static findings it has", () => {
    render(
      <SidebarSlotDomains
        items={[{ id: "DEVOPS", label: "DevOps", grade: null, notAudited: true, count: 3 }]}
      />
    );

    expect(screen.getByText("3")).toBeInTheDocument();
  });

  it("comes first, and a domain that was not in the run comes last", () => {
    render(
      <SidebarSlotDomains
        items={[
          { id: "testing", label: "testing", grade: null, score: null, count: 0, href: "/d/testing" },
          graded("security", "A", 95),
          graded("performance", "F", 10),
          { id: "devops", label: "devops", grade: null, score: null, notAudited: true, count: 0, href: "/d/devops" },
        ]}
      />
    );

    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/d/devops",
      "/d/performance",
      "/d/security",
      "/d/testing",
    ]);
  });
});
