import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The severity breakdown says "graded findings". On the all-findings page and
// on the domain page it must count the grade-bearing set only: the live grade
// counts when the run has them, else the visible OPEN/RESOLVED rows. FIXED,
// ACCEPTED_RISK and FALSE_POSITIVE rows stay in the list, outside the Active
// tier, and the filter chips do not count them either.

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
    resolveRunSlug: () => "2026-11-26",
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import AllFindingsPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/findings/page";
import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

function finding(id: string, severity: string, status: string) {
  return {
    id,
    severity,
    status,
    title: `Finding ${id}`,
    description: "Description",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    findingRef: null,
    category: "SECURITY",
    source: "LLM" as const,
    analyzerRun: null,
    auditResultId: "result-1",
    auditResult: { auditPrompt: { domain: "SECURITY" } },
  };
}

// One grade-bearing row (HIGH, OPEN) and three rows that do not bear a grade.
const findings = [
  finding("fixed-critical", "CRITICAL", "FIXED"),
  finding("open-high", "HIGH", "OPEN"),
  finding("false-positive-medium", "MEDIUM", "FALSE_POSITIVE"),
  finding("accepted-low", "LOW", "ACCEPTED_RISK"),
];

const zero = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

function liveGrade(highCount: number) {
  const counts = { ...zero, HIGH: highCount };
  return {
    overall: { grade: "C", cleanupEffort: "S", score: 70, counts },
    domains: { "result-1": { grade: "C", cleanupEffort: "S", score: 70, counts } },
    allClear: false,
  };
}

function installFetch(live: ReturnType<typeof liveGrade> | null) {
  global.fetch = vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input);
    if (url.includes("/findings")) {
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
        createdAt: "2026-11-26T00:00:00.000Z",
        completedAt: "2026-11-26T01:00:00.000Z",
        branch: "main",
        project: {
          id: "project-1",
          name: "Project 1",
          repoType: "filesystem",
          repoPath: "/tmp/project-1",
          branch: "main",
          _count: { auditRuns: 1 },
        },
        results: [
          {
            id: "result-1",
            grade: "C",
            score: 70,
            markdownRaw: "# Report",
            durationMs: 1000,
            auditPrompt: { domain: "SECURITY", name: "Security" },
            severityCounts: { ...zero, CRITICAL: 1, HIGH: 1, MEDIUM: 1, LOW: 1 },
            hiddenCount: 0,
          },
        ],
        liveGrade: live,
      }),
    }) as unknown as Response;
  }) as unknown as typeof fetch;
}

// The breakdown and the filters used to count different sets, and a note under
// the breakdown said so. They count one set now, so the note is gone.
const FINDINGS_NOTE =
  "Counts the open and resolved findings, the ones that set the grade, at their reviewed severity. The filters and the list hold every finding at the severity the auditor gave.";
const DOMAIN_NOTE =
  "Counts the open and resolved findings, the ones that set the grade, at their reviewed severity. The filters and the list use the severity the auditor gave; the filters also count false positives, and the list also shows fixed and accepted-risk findings.";

// The headline of the breakdown: "<n> graded finding(s)".
async function gradedHeadline() {
  const label = await screen.findByText(/^graded findings?$/);
  return label.parentElement?.textContent;
}

describe("severity breakdown counts the grade-bearing set", () => {
  describe("all-findings page", () => {
    beforeEach(() => {
      mockUseParams.mockReturnValue({ runSlug: "2026-11-26" });
    });

    it("uses the live grade counts when the run has them", async () => {
      installFetch(liveGrade(2));
      render(<AllFindingsPage />);
      await waitFor(() => expect(screen.getByText("Finding open-high")).toBeInTheDocument());
      expect(await gradedHeadline()).toBe("2graded findings");
    });

    it("falls back to the visible OPEN/RESOLVED rows without a live grade", async () => {
      installFetch(null);
      render(<AllFindingsPage />);
      await waitFor(() => expect(screen.getByText("Finding open-high")).toBeInTheDocument());
      expect(await gradedHeadline()).toBe("1graded finding");
    });

    it("counts only the grade-bearing rows in the filter chips", async () => {
      installFetch(null);
      render(<AllFindingsPage />);
      await waitFor(() => expect(screen.getByText("Finding open-high")).toBeInTheDocument());
      // The FIXED critical stays in the list, but not in the chips.
      expect(screen.getByText("Finding fixed-critical")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Critical (0)" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "High (1)" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "All (1)" })).toBeInTheDocument();
    });

    it("shows no note: the breakdown and the filters count one set", async () => {
      installFetch(liveGrade(2));
      render(<AllFindingsPage />);
      expect(await gradedHeadline()).toBe("2graded findings");
      expect(screen.queryByText(FINDINGS_NOTE)).not.toBeInTheDocument();
    });
  });

  describe("domain page", () => {
    beforeEach(() => {
      mockUseParams.mockReturnValue({ runSlug: "2026-11-26", domain: "security" });
    });

    it("uses the live domain counts when the run has them", async () => {
      // 3, not 2: the tier-based active count of these rows is 2.
      installFetch(liveGrade(3));
      render(<DomainDetailPage />);
      expect(await gradedHeadline()).toBe("3graded findings");
    });

    it("falls back to the visible OPEN/RESOLVED rows without a live grade", async () => {
      installFetch(null);
      render(<DomainDetailPage />);
      expect(await gradedHeadline()).toBe("1graded finding");
    });

    it("shows no note: the breakdown and the filters count one set", async () => {
      installFetch(liveGrade(3));
      render(<DomainDetailPage />);
      expect(await gradedHeadline()).toBe("3graded findings");
      expect(screen.queryByText(DOMAIN_NOTE)).not.toBeInTheDocument();
    });
  });
});
