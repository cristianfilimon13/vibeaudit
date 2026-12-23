import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainHistoryEntry } from "@/lib/audit/domain-match/compare-types";

// [Bug] Re-audited domain shows the run date. A single-domain re-audit
// replaces one result inside an older run. The page showed the run's start
// date beside the new result's duration and findings, so a re-audit that
// finished read as one that changed nothing.
// The page formats dates in the local time zone, so the fixtures sit at local
// noon: the expected calendar day holds in every time zone.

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
    resolveRunSlug: () => "2026-11-20",
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

/** ISO of local noon on a calendar day (month is 1-based). */
function localNoon(year: number, month: number, day: number): string {
  return new Date(year, month - 1, day, 12).toISOString();
}

const RUN_CREATED_AT = localNoon(2026, 11, 20);

function historyEntry(createdAt: string, supersededAt: string | null): DomainHistoryEntry {
  return {
    resultId: supersededAt ? "result-older" : "result-1",
    createdAt,
    supersededAt,
    grade: "B",
    score: 85,
    visibleFindingCount: 0,
    matchState: supersededAt ? "COMPLETED" : null,
    certified: true,
  };
}

function serveDomain({ resultCreatedAt, reaudited }: { resultCreatedAt: string; reaudited: boolean }) {
  const live = historyEntry(resultCreatedAt, null);
  const history = reaudited ? [historyEntry(RUN_CREATED_AT, resultCreatedAt)] : [];
  global.fetch = vi.fn((input: string | URL) => {
    const url = String(input);
    if (url.endsWith("/history")) return Promise.resolve(Response.json({ live, history }));
    if (url.includes("/audit-one")) return Promise.resolve(Response.json({ status: "idle" }));
    if (url.includes("/findings")) return Promise.resolve(Response.json({ data: [] }));
    return Promise.resolve(
      Response.json({
        id: "run-1",
        status: "COMPLETED",
        createdAt: RUN_CREATED_AT,
        completedAt: resultCreatedAt,
        project: {
          id: "project-1",
          name: "Project 1",
          repoType: "filesystem",
          repoPath: "/tmp/repo",
          branch: "main",
          _count: { auditRuns: 1 },
        },
        results: [
          {
            id: "result-1",
            grade: "D",
            score: 65,
            durationMs: 1_718_048,
            createdAt: resultCreatedAt,
            auditPrompt: { domain: "ACCESSIBILITY", name: "Accessibility" },
            severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
            hiddenCount: 0,
          },
        ],
      })
    );
  }) as typeof fetch;
}

/** The mono line under the domain title: findings · score · date · duration. */
async function headerLine(): Promise<HTMLElement> {
  const title = await screen.findByRole("heading", { level: 1, name: "Accessibility" });
  const line = title.nextElementSibling;
  if (!(line instanceof HTMLElement)) throw new Error("no header line under the title");
  await waitFor(() => expect(line).toHaveTextContent("28m 38s"));
  return line;
}

describe("domain page result date", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-20", domain: "accessibility" });
  });

  it("shows the re-audit's date and says the domain was re-audited", async () => {
    serveDomain({ resultCreatedAt: localNoon(2026, 12, 1), reaudited: true });
    render(<DomainDetailPage />);

    const line = await headerLine();
    await waitFor(() => expect(line).toHaveTextContent("re-audited 1 Dec 2026"));
    expect(line).not.toHaveTextContent("20 Nov 2026");
    expect(screen.getByText(/open · 1 Dec 2026$/)).toBeInTheDocument();
  });

  it("shows the result's own date with no re-audit label on a first audit", async () => {
    // A long run that passes midnight: the result lands a day after the run
    // started, but nothing re-audited it.
    serveDomain({ resultCreatedAt: localNoon(2026, 11, 21), reaudited: false });
    render(<DomainDetailPage />);

    const line = await headerLine();
    await waitFor(() => expect(line).toHaveTextContent("21 Nov 2026"));
    expect(line).not.toHaveTextContent("re-audited");
    expect(screen.getByText(/open · 21 Nov 2026$/)).toBeInTheDocument();
  });
});
