import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A11y H-05 (2026-12-01 audit): these controls had no programmatic name, or a
// placeholder only, which disappears once text is entered.

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { RecentRuns } from "@/components/dashboard/recent-runs";
import { ApiBudgetCard } from "@/components/projects/api-budget-card";
import { ByokProjectCard } from "@/components/projects/byok-project-card";
import { PromptEditor } from "@/components/prompts/prompt-editor";
import { InstallationRepoPicker } from "@/components/redesign/projects/new/installation-repo-picker";
import { RepoPicker } from "@/components/redesign/projects/new/repo-picker";
import { ProjectsToolbar } from "@/components/redesign/projects/projects-toolbar";

class MockIntersectionObserver {
  observe() {}
  disconnect() {}
}

function stubFetch(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => body }))
  );
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
});

describe("control names", () => {
  it.each([true, false])("names the BYOK switch the same when it is %s", (on) => {
    render(<ByokProjectCard projectId="p1" initialUseByok={on} />);

    expect(
      screen.getByRole("switch", { name: "Use your own Anthropic key" })
    ).toHaveAttribute("aria-checked", String(on));
  });

  it("labels the super-admin extra budget field", async () => {
    stubFetch({
      currentSpend: 1,
      effectiveCap: 10,
      monthlyUsdCap: 10,
      cycleStart: "2026-12-01T00:00:00.000Z",
      cycleEnd: "2026-12-31T00:00:00.000Z",
      percent: 10,
      breakdown: [],
      capAlertThreshold: 80,
      override: null,
      engine: "claude_api",
    });
    render(<ApiBudgetCard projectId="p1" isSuperAdmin />);

    expect(await screen.findByLabelText("Extra budget (USD)")).toHaveAttribute("type", "number");
  });

  // M-02: the default badge text on the amber fill was about 2.7:1 in light mode.
  it("uses dark ink on the near-limit badge", async () => {
    stubFetch({
      currentSpend: 9,
      effectiveCap: 10,
      monthlyUsdCap: 10,
      cycleStart: "2026-12-01T00:00:00.000Z",
      cycleEnd: "2026-12-31T00:00:00.000Z",
      percent: 90,
      breakdown: [],
      capAlertThreshold: 80,
      override: null,
      engine: "claude_api",
    });
    render(<ApiBudgetCard projectId="p1" isSuperAdmin={false} />);

    const badge = await screen.findByText("Near limit");
    expect(badge).toHaveClass("bg-amber-500", "text-ink-1000");
    expect(badge).not.toHaveClass("text-primary-foreground");
  });

  it("labels the custom prompt field", () => {
    render(<PromptEditor projectId="p1" auditPromptId="a1" initialUserContent="x" />);

    expect(screen.getByRole("textbox", { name: "Custom prompt" })).toBeInTheDocument();
  });

  it("labels the projects search", () => {
    render(
      <ProjectsToolbar
        search="x"
        onSearch={vi.fn()}
        view="cards"
        onView={vi.fn()}
        visible={1}
        total={1}
      />
    );

    expect(screen.getByRole("textbox", { name: "Search projects" })).toBeInTheDocument();
  });

  it("labels the recent-runs search and project filter", () => {
    render(
      <RecentRuns
        runs={[
          {
            id: "run-1",
            status: "COMPLETED",
            retryCount: 0,
            overallGrade: "B",
            completedAt: "2026-12-01T00:00:00.000Z",
            createdAt: "2026-12-01T00:00:00.000Z",
            startedAt: null,
            errorMessage: null,
            project: { id: "p1", name: "One" },
            runNumber: 1,
            score: 80,
            findingCount: 0,
            severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
            durationMs: null,
          },
        ]}
        statusCounts={{ COMPLETED: 1, RUNNING: 0, FAILED: 0 }}
        allProjects={[
          { id: "p1", name: "One" },
          { id: "p2", name: "Two" },
        ]}
      />
    );

    expect(screen.getByRole("textbox", { name: "Filter runs by project name" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toBeInTheDocument();
  });

  it("labels the PAT repository search", async () => {
    stubFetch({ repos: [], hasMore: false });
    render(<RepoPicker onPick={() => {}} />);

    expect(await screen.findByRole("textbox", { name: "Search repositories" })).toBeInTheDocument();
  });

  it("labels the installation repository search", async () => {
    stubFetch({ repositories: [], repos: [] });
    render(
      <InstallationRepoPicker
        installation={{
          id: "i1",
          installationId: "123",
          accountLogin: "acme",
          accountType: "Organization",
          repositories: [],
        }}
        onPick={() => {}}
      />
    );

    expect(await screen.findByRole("textbox", { name: "Search repositories" })).toBeInTheDocument();
  });
});
