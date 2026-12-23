import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { ProjectRunningBadge } from "@/components/active-runs/project-running-badge";

const useActiveRunsMock = vi.fn();
vi.mock("@/components/active-runs/active-runs-context", () => ({
  useActiveRuns: () => useActiveRunsMock(),
}));

function setActive(runs: Array<{ id: string; projectId: string; status: string }>) {
  const byProjectId = new Map(runs.map((r) => [r.projectId, r]));
  useActiveRunsMock.mockReturnValue({ runs, byProjectId, isLoading: false });
}

beforeEach(() => {
  useActiveRunsMock.mockReset();
});

describe("ProjectRunningBadge", () => {
  it("renders nothing when project has no active run", () => {
    setActive([]);
    const { container } = render(<ProjectRunningBadge projectId="p1" />);
    expect(container.firstChild).toBeNull();
  });

  it("renders pulsing dot when project has an active RUNNING run", () => {
    setActive([{ id: "r1", projectId: "p1", status: "RUNNING" }]);
    render(<ProjectRunningBadge projectId="p1" />);
    const badge = screen.getByRole("status");
    expect(badge).toHaveAttribute("aria-label", "Audit running…");
    expect(badge).toHaveAttribute("title", "Audit running…");
    expect(badge.className).toContain("animate-pulse");
  });

  it("uses 'Audit preparing…' label for PREPARING_INDEX", () => {
    setActive([{ id: "r1", projectId: "p1", status: "PREPARING_INDEX" }]);
    render(<ProjectRunningBadge projectId="p1" />);
    const badge = screen.getByRole("status");
    expect(badge).toHaveAttribute("aria-label", "Audit preparing…");
  });

  it("uses 'Refining…' label when status is REFINING", () => {
    setActive([{ id: "r1", projectId: "p1", status: "REFINING" }]);
    render(<ProjectRunningBadge projectId="p1" />);
    const badge = screen.getByRole("status");
    expect(badge).toHaveAttribute("aria-label", "Refining…");
  });

  it("does not render when active run belongs to a different project", () => {
    setActive([{ id: "r1", projectId: "p-other", status: "RUNNING" }]);
    const { container } = render(<ProjectRunningBadge projectId="p1" />);
    expect(container.firstChild).toBeNull();
  });

  it("merges a custom className with the default classes", () => {
    setActive([{ id: "r1", projectId: "p1", status: "RUNNING" }]);
    render(<ProjectRunningBadge projectId="p1" className="ml-4" />);
    const badge = screen.getByRole("status");
    expect(badge.className).toContain("ml-4");
    expect(badge.className).toContain("bg-amber-400");
  });
});
