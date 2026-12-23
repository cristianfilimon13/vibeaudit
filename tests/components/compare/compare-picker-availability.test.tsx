import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// [Bug] Compare audits stays clickable with fewer than two completed runs.
// The picker greyed out its button with one completed audit and said nothing.
// It now gives the same reason as the "Compare audits" buttons.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const setContext = vi.hoisted(() => vi.fn());

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext }),
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "project-1",
    projectSlug: "project-1",
    resolveRunId: () => undefined,
    resolveRunSlug: () => undefined,
  }),
}));

import ComparePickPage from "@/app/(dashboard)/projects/[projectSlug]/compare/page";
import { SidebarSlotAudits } from "@/components/redesign/chrome/sidebar-slot-audits";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import type { SidebarContext } from "@/lib/redesign/sidebar-types";

const COMPLETE: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 16,
  notEvaluated: [],
  complete: true,
};
const PARTIAL: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 14,
  notEvaluated: [
    { domain: "SECURITY", outcome: "FAILED" },
    { domain: "DEVOPS", outcome: "MISSING" },
  ],
  complete: false,
};

interface RunRow {
  id: string;
  slug: string;
  status: string;
  overallGrade: string | null;
  createdAt: string;
  completedAt: string;
  score: number | null;
  findingCount: number | null;
  coverage: RunCoverage | null;
  _count: { results: number };
}

function run(id: string, status: string, createdAt: string): RunRow {
  return {
    id,
    slug: `${id}-slug`,
    status,
    overallGrade: status === "COMPLETED" ? "B" : null,
    createdAt,
    completedAt: createdAt,
    score: status === "COMPLETED" ? 82 : null,
    findingCount: status === "COMPLETED" ? 12 : null,
    coverage: status === "COMPLETED" ? COMPLETE : null,
    _count: { results: 16 },
  };
}

function partialRun(id: string, createdAt: string, findingCount: number): RunRow {
  return { ...run(id, "COMPLETED", createdAt), overallGrade: null, score: null, findingCount, coverage: PARTIAL };
}

// Serves the runs list the way the server does: newest first, the `status`
// filter applied, then the first `limit` rows.
function serveRuns(runs: RunRow[]) {
  global.fetch = vi.fn().mockImplementation(async (input: string | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/projects/project-1/runs") {
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }
    const status = url.searchParams.get("status");
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const page = runs
      .filter((r) => !status || r.status === status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
    return { ok: true, json: async () => ({ data: page }) } as Response;
  }) as unknown as typeof fetch;
}

describe("compare picker availability", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("disables the compare button and says why with one completed audit", async () => {
    serveRuns([
      run("run-1", "COMPLETED", "2026-11-24T00:00:00.000Z"),
      run("run-2", "FAILED", "2026-11-23T00:00:00.000Z"),
    ]);
    render(<ComparePickPage />);

    const cta = await screen.findByRole("button", { name: "Pick run B" });
    expect(cta).toHaveAttribute("aria-disabled", "true");
    expect(cta).toHaveAccessibleDescription(
      expect.stringContaining("Compare needs two completed audits. This project has 1.")
    );
  });

  it("enables the compare button with two completed audits", async () => {
    serveRuns([
      run("run-2", "COMPLETED", "2026-11-28T00:00:00.000Z"),
      run("run-1", "COMPLETED", "2026-11-24T00:00:00.000Z"),
    ]);
    render(<ComparePickPage />);

    const cta = await screen.findByRole("button", { name: "Compare run #1 vs run #2" });
    expect(cta).toBeEnabled();
    expect(cta).not.toHaveAttribute("aria-disabled", "true");
  });

  // Review round 1: 20 newer FAILED runs filled the first page, so the picker
  // said "none yet" while the project page let the user compare.
  it("finds completed audits older than twenty failed runs", async () => {
    const failed = Array.from({ length: 20 }, (_, i) =>
      run(`failed-${i}`, "FAILED", `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00.000Z`)
    );
    serveRuns([
      ...failed,
      run("run-2", "COMPLETED", "2026-11-05T00:00:00.000Z"),
      run("run-1", "COMPLETED", "2026-11-01T00:00:00.000Z"),
    ]);
    render(<ComparePickPage />);

    const cta = await screen.findByRole("button", { name: "Compare run #1 vs run #2" });
    expect(cta).toBeEnabled();
    expect(cta).not.toHaveAttribute("aria-disabled", "true");
  });
});

const MESSAGE =
  "Partial audit · 14 of 16 domains audited. Security failed. DevOps has no result.";

describe("compare picker with a partial run", () => {
  beforeEach(() => {
    setContext.mockClear();
    serveRuns([
      partialRun("run-2", "2026-11-28T00:00:00.000Z", 0),
      run("run-1", "COMPLETED", "2026-11-24T00:00:00.000Z"),
    ]);
  });

  it("shows the coverage message on the card, and no score or finding count of zero", async () => {
    render(<ComparePickPage />);

    // The run is in both columns.
    const [card] = await screen.findAllByRole("button", { name: /Run #1/ });
    expect(card).toHaveTextContent(MESSAGE);
    expect(card).not.toHaveTextContent(/\/100|0 findings|0 critical/);
  });

  // The page showed "0 findings" for every run, and a score made from the grade.
  it("shows the score and the finding count of a complete run", async () => {
    render(<ComparePickPage />);

    const [card] = await screen.findAllByRole("button", { name: /Run #2/ });
    expect(card).toHaveTextContent("12 findings");
    expect(card).toHaveTextContent("82/100");
    expect(card).not.toHaveTextContent(/0 critical|Partial audit/);
  });

  it("does not promise a fixed number of domains", async () => {
    render(<ComparePickPage />);

    await screen.findAllByRole("button", { name: /Run #1/ });
    expect(screen.getByText(/Pick two runs/)).not.toHaveTextContent(/16/);
  });

  it("gives the sidebar the message for the partial run and the score for the complete one", async () => {
    render(<ComparePickPage />);

    await waitFor(() => {
      const context = setContext.mock.lastCall?.[0] as SidebarContext;
      expect(context.kind === "audits" ? context.items : []).toHaveLength(2);
    });
    const context = setContext.mock.lastCall?.[0] as SidebarContext;
    if (context.kind !== "audits") throw new Error("The picker did not fill the sidebar");
    const { container } = render(<SidebarSlotAudits items={context.items} currentRunId="run-2" />);

    const [partial, complete] = within(container).getAllByRole("link");
    expect(partial).toHaveTextContent(MESSAGE);
    expect(partial).not.toHaveTextContent("/100");
    expect(complete).toHaveTextContent("82/100");
    expect(complete).not.toHaveTextContent("Partial audit");
  });
});
