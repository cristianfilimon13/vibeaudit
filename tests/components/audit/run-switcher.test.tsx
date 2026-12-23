import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "p1",
    projectSlug: "p1",
    resolveRunId: (s: string) => s,
    resolveRunSlug: (id: string) => id,
  }),
}));

import { RunSwitcher } from "@/components/audit/run-switcher";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import type { RunSource } from "@/lib/audit/run-source-label";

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
  evaluated: 15,
  notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }],
  complete: false,
};

interface RunRow extends RunSource {
  id: string;
  status: string;
  overallGrade: string | null;
  coverage: RunCoverage | null;
  createdAt: string;
  completedAt: string | null;
}

const run = (id: string): RunRow => ({
  id,
  status: "COMPLETED",
  overallGrade: "B",
  coverage: COMPLETE,
  createdAt: "2026-06-01T00:00:00.000Z",
  completedAt: "2026-06-01T00:08:00.000Z",
});

function mockRunsResponse(data: RunRow[]) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ data }),
  }) as unknown as typeof fetch;
}

beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  vi.restoreAllMocks();
  // An open list gives the focus back in a timer after it closes. Without the wait,
  // the timer of the last test can fire after the DOM is gone.
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

describe("RunSwitcher", () => {
  it("renders nothing when the project has a single run (nothing to switch to)", async () => {
    mockRunsResponse([run("run-1")]);
    const { container } = render(<RunSwitcher projectId="p1" currentRunId="run-1" />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("renders a switcher trigger when multiple runs exist", async () => {
    mockRunsResponse([run("run-1"), run("run-2")]);
    render(<RunSwitcher projectId="p1" currentRunId="run-2" />);
    await waitFor(() => expect(screen.getByRole("combobox")).toBeInTheDocument());
  });

  it("renders nothing when the runs payload is malformed (defensive)", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({}),
    }) as unknown as typeof fetch;
    const { container } = render(<RunSwitcher projectId="p1" currentRunId="run-1" />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("names the code of a run, and a run that is not on the main branch", async () => {
    mockRunsResponse([
      run("run-1"),
      { ...run("run-2"), branch: "fix/auth", headSha: "0123456789abcdef", offMain: true },
    ]);
    // jsdom has no scrollIntoView; the open list scrolls to its current run.
    Element.prototype.scrollIntoView = vi.fn();
    render(<RunSwitcher projectId="p1" currentRunId="run-2" />);

    fireEvent.keyDown(await screen.findByRole("combobox"), { key: "Enter" });

    const [plain, offMain] = await screen.findAllByRole("option");
    expect(plain).toHaveTextContent(/· B$/);
    expect(offMain).toHaveTextContent(/· B · fix\/auth@0123456 · not on main \(current\)$/);
  });

  it("says how much of a partial run was audited, in the place of the grade", async () => {
    mockRunsResponse([
      { ...run("run-1"), overallGrade: null, coverage: PARTIAL, branch: "main", headSha: "abcdef0123" },
      run("run-2"),
      { ...run("run-3"), status: "FAILED", overallGrade: null, coverage: null, completedAt: null },
    ]);
    Element.prototype.scrollIntoView = vi.fn();
    render(<RunSwitcher projectId="p1" currentRunId="run-2" />);

    fireEvent.keyDown(await screen.findByRole("combobox"), { key: "Enter" });

    const [partial, complete, failed] = await screen.findAllByRole("option");
    expect(partial).toHaveTextContent(
      /· Partial audit · 15 of 16 domains audited\. DevOps failed\. · main@abcdef0$/
    );
    expect(complete).toHaveTextContent(/· B \(current\)$/);
    // A run with no verdict shows its date alone, in the format of the reader.
    const startedOn = new Date(run("run-3").createdAt).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    expect(failed.textContent).toBe(startedOn);
  });
});
