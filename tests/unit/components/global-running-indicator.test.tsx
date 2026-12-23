import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { GlobalRunningIndicator } from "@/components/active-runs/global-running-indicator";

const useActiveRunsMock = vi.fn();
vi.mock("@/components/active-runs/active-runs-context", () => ({
  useActiveRuns: () => useActiveRunsMock(),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

function setRuns(runs: Array<{ id: string; projectId: string; status: string }>) {
  // The indicator navigates by slug; in this fixture slug == id.
  const enriched = runs.map((r) => ({
    ...r,
    slug: r.id,
    projectSlug: r.projectId,
  }));
  const byProjectId = new Map(enriched.map((r) => [r.projectId, r]));
  useActiveRunsMock.mockReturnValue({ runs: enriched, byProjectId, isLoading: false });
}

beforeEach(() => {
  useActiveRunsMock.mockReset();
});

describe("GlobalRunningIndicator", () => {
  it("renders nothing when there are no active runs", () => {
    setRuns([]);
    const { container } = render(<GlobalRunningIndicator />);
    expect(container.firstChild).toBeNull();
  });

  it("links to the single run when only one is active", () => {
    setRuns([{ id: "r1", projectId: "p1", status: "RUNNING" }]);
    render(<GlobalRunningIndicator />);
    const link = screen.getByRole("link", { name: "Audit running…" });
    expect(link).toHaveAttribute("href", "/projects/p1/runs/r1");
    expect(link).toHaveAttribute("title", "Audit running…");
  });

  it("links to /dashboard and shows the count when multiple runs are active", () => {
    setRuns([
      { id: "r1", projectId: "p1", status: "RUNNING" },
      { id: "r2", projectId: "p2", status: "REFINING" },
      { id: "r3", projectId: "p3", status: "PENDING" },
    ]);
    render(<GlobalRunningIndicator />);
    const link = screen.getByRole("link", { name: "3 audits running" });
    expect(link).toHaveAttribute("href", "/dashboard");
    expect(link.textContent).toContain("3");
  });

  it("does not render a count number when there is exactly one run", () => {
    setRuns([{ id: "r1", projectId: "p1", status: "RUNNING" }]);
    render(<GlobalRunningIndicator />);
    const link = screen.getByRole("link");
    expect(link.textContent ?? "").not.toMatch(/\d/);
  });
});
