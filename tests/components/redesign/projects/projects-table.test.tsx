import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { EFFORT_HELP_TEXT } from "@/components/redesign/primitives/effort-badge";
import type { RedesignProjectCardData } from "@/components/redesign/projects/project-card";
import { ProjectsTable } from "@/components/redesign/projects/projects-table";

// The Radix tooltip measures its arrow with ResizeObserver; jsdom has none.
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
  id: string,
  severityCounts: RedesignProjectCardData["severityCounts"],
  extra: Partial<RedesignProjectCardData> = {}
): RedesignProjectCardData {
  return {
    id,
    slug: id,
    name: id,
    repoPath: `acme/${id}`,
    branch: "main",
    grade: "C",
    cleanupEffort: "M",
    score: 70,
    runsCount: 1,
    lastCompletedAt: "2026-11-20T10:00:00.000Z",
    findingCount: Object.values(severityCounts).reduce((sum, count) => sum + (count ?? 0), 0),
    severityCounts,
    ...extra,
  };
}

// "noisy" has the most findings but the fewest graded ones: the default sort
// must use the graded count.
const PROJECTS = [
  project("noisy", { low: 2, info: 40 }),
  project("busy", { critical: 1, high: 3, medium: 10, low: 6, info: 1 }),
  project("calm", { high: 5, medium: 2, low: 3, info: 0 }),
];

function rowNames() {
  // The full-row overlay link is aria-hidden, so the title link is the row's only link.
  return screen.getAllByTestId("projects-table-row").map((row) => within(row).getByRole("link").textContent);
}

function header(name: string) {
  return screen.getByRole("button", { name: new RegExp(`^${name}`) });
}

describe("ProjectsTable", () => {
  it("shows the graded columns and drops Findings, Severity Mix and Critical", () => {
    render(<ProjectsTable projects={PROJECTS} emptyState={null} />);

    for (const name of ["Graded findings", "Crit", "High", "Med", "Low", "Info", "Score", "Runs", "Last Run"]) {
      expect(header(name)).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "Effort" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Findings/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/severity mix/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Critical/ })).not.toBeInTheDocument();
  });

  it("sorts by the graded count, descending, by default", () => {
    render(<ProjectsTable projects={PROJECTS} emptyState={null} />);

    expect(rowNames()).toEqual(["busy", "calm", "noisy"]);
  });

  it("sorts by each severity column, descending then ascending", () => {
    render(<ProjectsTable projects={PROJECTS} emptyState={null} />);

    fireEvent.click(header("High"));
    expect(rowNames()).toEqual(["calm", "busy", "noisy"]);
    fireEvent.click(header("High"));
    expect(rowNames()).toEqual(["noisy", "busy", "calm"]);

    fireEvent.click(header("Info"));
    expect(rowNames()).toEqual(["noisy", "busy", "calm"]);

    fireEvent.click(header("Med"));
    expect(rowNames()).toEqual(["busy", "calm", "noisy"]);

    fireEvent.click(header("Low"));
    expect(rowNames()).toEqual(["busy", "calm", "noisy"]);

    fireEvent.click(header("Crit"));
    expect(rowNames()[0]).toBe("busy");
  });

  it("draws every bar on one scale: the most graded findings", () => {
    render(<ProjectsTable projects={PROJECTS} emptyState={null} />);

    const widths = screen.getAllByTestId("severity-mix-fill").map((fill) => fill.style.width);
    // busy 20 graded, calm 10, noisy 2.
    expect(widths).toEqual(["100%", "50%", "10%"]);
    expect(
      screen.getByText("Bars share one scale: the longest is 20 graded findings.")
    ).toBeInTheDocument();
  });

  it("shows a muted dot for a 0 count and the count otherwise", () => {
    render(<ProjectsTable projects={[PROJECTS[2]]} emptyState={null} />);

    const row = screen.getByTestId("projects-table-row");
    // calm has no critical and no info finding. The path separator is a visible "·" too.
    expect(within(row).getAllByText("·", { selector: "[aria-hidden=true]" })).toHaveLength(2);
    expect(within(row).getByText("5")).toHaveClass("font-semibold");
  });

  it("keeps a new project out of the scale and shows no audits yet", () => {
    render(
      <ProjectsTable
        projects={[...PROJECTS, project("fresh", {}, { isNew: true, grade: null, runsCount: 0 })]}
        emptyState={null}
      />
    );

    expect(screen.getByText("no audits yet")).toBeInTheDocument();
    expect(screen.getAllByTestId("severity-mix-fill")[0].style.width).toBe("100%");
  });

  // Zeros would read as a clean audit of the main branch.
  it("shows no number for a project whose only runs are off the main branch", () => {
    render(
      <ProjectsTable
        projects={[
          project("branched", {}, { grade: null, hasOnlyOffMainRuns: true, runsCount: 2 }),
        ]}
        emptyState={null}
      />
    );

    const row = screen.getByTestId("projects-table-row");
    expect(within(row).getByText("no audits on main yet")).toHaveAttribute(
      "title",
      "Only runs on main count in the grade."
    );
    expect(within(row).queryByText("0")).not.toBeInTheDocument();
    // Its runs exist.
    expect(within(row).getByText("2")).toBeInTheDocument();
  });

  it("opens the effort help on keyboard focus", async () => {
    render(<ProjectsTable projects={PROJECTS} emptyState={null} />);

    const trigger = screen.getByRole("button", { name: "Effort" });
    act(() => trigger.focus());

    expect(await screen.findByRole("tooltip")).toHaveTextContent(EFFORT_HELP_TEXT);
  });

  // At 620px the fixed columns leave Project ~50px, and a NEW badge hides the
  // title. The count columns go at 760px, where Project still has ~120px.
  it("hides the count columns at 760px, with the grid template that drops them", () => {
    render(<ProjectsTable projects={PROJECTS} emptyState={null} />);

    const critHeader = header("Crit").parentElement as HTMLElement;
    expect(critHeader).toHaveClass("@max-[760px]:hidden");
    expect(critHeader.parentElement?.className).toContain("@max-[760px]:[grid-template-columns:");
    expect(critHeader.parentElement?.className).not.toContain("@max-[620px]");
  });

  it("shows the empty state and no footer when there are no rows", () => {
    render(<ProjectsTable projects={[]} emptyState={<p>No projects yet.</p>} />);

    expect(screen.getByText("No projects yet.")).toBeInTheDocument();
    expect(screen.queryByText(/Info findings don't count/)).not.toBeInTheDocument();
  });
});
