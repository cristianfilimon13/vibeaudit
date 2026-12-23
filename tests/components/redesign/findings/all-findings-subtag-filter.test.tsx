import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Sub-tag chips are data-driven off findings actually present in the run
// (Finding.category), combine with the existing severity filter, and the
// deep-link reset extends to them.

const mockUseParams = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound");
  },
}));

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: vi.fn() }),
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "project-1",
    projectSlug: "project-1",
    resolveRunId: () => "run-1",
    resolveRunSlug: () => "2026-08-09",
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import AllFindingsPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/findings/page";

function makeFinding(overrides: Partial<Record<string, unknown>>) {
  return {
    id: "finding-default",
    severity: "MEDIUM",
    status: "OPEN",
    title: "Default finding",
    description: "Default description",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    findingRef: null,
    category: "General",
    source: "LLM" as const,
    analyzerRun: null,
    auditResultId: "result-1",
    auditResult: { auditPrompt: { domain: "ERROR_HANDLING" } },
    ...overrides,
  };
}

const findings = [
  makeFinding({
    id: "f-error-handling-critical",
    severity: "CRITICAL",
    title: "Unhandled rejection crashes worker",
    category: "ERROR_HANDLING",
    auditResultId: "result-1",
    auditResult: { auditPrompt: { domain: "ERROR_HANDLING" } },
  }),
  makeFinding({
    id: "f-business-rules-high",
    severity: "HIGH",
    title: "Discount rule ignores currency",
    category: "BUSINESS_RULES",
    auditResultId: "result-3",
    auditResult: { auditPrompt: { domain: "BUSINESS_RULES" } },
  }),
  makeFinding({
    id: "f-security-critical",
    severity: "CRITICAL",
    title: "Hardcoded credential in config",
    category: "SECURITY",
    auditResultId: "result-2",
    auditResult: { auditPrompt: { domain: "SECURITY" } },
  }),
  makeFinding({
    id: "f-legacy-medium",
    severity: "MEDIUM",
    title: "Legacy free-text finding",
    category: "General",
    auditResultId: "result-1",
    auditResult: { auditPrompt: { domain: "ERROR_HANDLING" } },
  }),
];

function makeFetch() {
  return vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.includes("/api/runs/run-1/findings")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          data: findings,
          pagination: { page: 1, limit: 100, total: findings.length, totalPages: 1 },
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        id: "run-1",
        status: "COMPLETED",
        createdAt: "2026-08-09T00:00:00.000Z",
        completedAt: "2026-08-09T01:00:00.000Z",
        branch: "main",
        project: {
          id: "project-1",
          name: "Project 1",
          repoType: "filesystem",
          repoPath: "/tmp/project-1",
          branch: "main",
        },
        results: [
          {
            id: "result-1",
            grade: "B",
            score: 82,
            auditPrompt: { domain: "ERROR_HANDLING", name: "Error Handling" },
          },
          {
            id: "result-2",
            grade: "C",
            score: 74,
            auditPrompt: { domain: "SECURITY", name: "Security" },
          },
          {
            id: "result-3",
            grade: "B",
            score: 80,
            auditPrompt: { domain: "BUSINESS_RULES", name: "Business Rules" },
          },
        ],
        liveGrade: null,
      }),
    }) as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("AllFindingsPage sub-tag filter", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-08-09" });
    global.fetch = makeFetch();
    window.location.hash = "";
  });

  it("renders chips only for categories DOMAIN_META recognizes, with counts, and never for General", async () => {
    render(<AllFindingsPage />);

    await waitFor(() => {
      expect(screen.getByText("Unhandled rejection crashes worker")).toBeInTheDocument();
    });

    // Each chip is a button labeled "<Label> (<count>)" — querying by that exact
    // accessible name also proves the count, and sidesteps the fact that a
    // finding row can independently render the same label as its own sub-tag
    // badge (both features are expected to coexist on screen).
    expect(screen.getByRole("button", { name: "Error Handling (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Business Rules (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Security (1)" })).toBeInTheDocument();
    // "General" has no DOMAIN_META entry — must never render as a chip.
    expect(screen.queryByRole("button", { name: /general/i })).not.toBeInTheDocument();
  });

  it("combines the severity filter and the sub-tag filter as an intersection", async () => {
    render(<AllFindingsPage />);

    await waitFor(() => {
      expect(screen.getByText("Hardcoded credential in config")).toBeInTheDocument();
    });

    // Both CRITICAL findings are visible before any filter is applied.
    expect(screen.getByText("Unhandled rejection crashes worker")).toBeInTheDocument();
    expect(screen.getByText("Hardcoded credential in config")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Critical (2)" }));
    fireEvent.click(screen.getByRole("button", { name: "Error Handling (1)" }));

    // critical + ERROR_HANDLING -> only the finding matching both survives.
    expect(screen.getByText("Unhandled rejection crashes worker")).toBeInTheDocument();
    expect(screen.queryByText("Hardcoded credential in config")).not.toBeInTheDocument();
    expect(screen.queryByText("Discount rule ignores currency")).not.toBeInTheDocument();
    expect(screen.queryByText("Legacy free-text finding")).not.toBeInTheDocument();
  });

  it("resets both the severity and sub-tag filters when a deep-linked finding is hidden", async () => {
    render(<AllFindingsPage />);

    await waitFor(() => {
      expect(screen.getByText("Discount rule ignores currency")).toBeInTheDocument();
    });

    // Filter down to a combination that hides the deep-linked finding (BUSINESS_RULES/HIGH).
    fireEvent.click(screen.getByRole("button", { name: "Critical (2)" }));
    fireEvent.click(screen.getByRole("button", { name: "Security (1)" }));
    expect(screen.queryByText("Discount rule ignores currency")).not.toBeInTheDocument();

    window.location.hash = "#finding-f-business-rules-high";
    fireEvent(window, new Event("hashchange"));

    await waitFor(() => {
      expect(screen.getByText("Discount rule ignores currency")).toBeInTheDocument();
    });
    // Both filter rows are back to "All".
    expect(screen.getByRole("button", { name: "All (4)" })).toHaveClass("bg-amber-500");
    expect(screen.getByRole("button", { name: "All sub-tags (4)" })).toHaveClass("bg-amber-500");
  });

  // A11y M-09: the selected filter showed by colour alone.
  it("exposes the selected severity and sub-tag filters as aria-pressed", async () => {
    render(<AllFindingsPage />);
    await waitFor(() => {
      expect(screen.getByText("Unhandled rejection crashes worker")).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "All (4)" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Critical (2)" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Critical (2)" }));
    expect(screen.getByRole("button", { name: "Critical (2)" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "All (4)" })).toHaveAttribute("aria-pressed", "false");

    expect(screen.getByRole("button", { name: "All sub-tags (4)" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Security (1)" }));
    expect(screen.getByRole("button", { name: "Security (1)" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "All sub-tags (4)" })).toHaveAttribute("aria-pressed", "false");
  });
});
