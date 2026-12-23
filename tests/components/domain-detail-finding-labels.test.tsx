import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainFindingLabelsResponse } from "@/lib/audit/domain-match/compare-types";

// [Task] Show New or Still there on each finding after a re-audit. The domain
// page reads one label per finding from the finding-labels endpoint and shows
// it on the row. No label when the endpoint has none or fails.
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
    resolveRunSlug: () => "2026-11-24",
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";

/** ISO of local noon on a calendar day (month is 1-based). */
function localNoon(year: number, month: number, day: number): string {
  return new Date(year, month - 1, day, 12).toISOString();
}

const LABELS_URL = "/api/runs/run-1/domains/ACCESSIBILITY/finding-labels";

function makeFinding(id: string, title: string) {
  return {
    id,
    severity: "MEDIUM",
    status: "OPEN",
    title,
    description: `${title} description`,
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    findingRef: null,
    category: "General",
    source: "LLM",
    analyzerRun: null,
  };
}

const FINDINGS = [
  makeFinding("f-kept", "Missing label"),
  makeFinding("f-old", "Focus ring removed"),
  makeFinding("f-new", "Low contrast"),
];

function serve(labels: () => Promise<Response>) {
  global.fetch = vi.fn((input: string | URL) => {
    const url = String(input);
    if (url === LABELS_URL) return labels();
    if (url.endsWith("/history")) return Promise.resolve(Response.json({ live: null, history: [] }));
    if (url.includes("/audit-one")) return Promise.resolve(Response.json({ status: "idle" }));
    if (url.includes("/findings")) return Promise.resolve(Response.json({ data: FINDINGS }));
    return Promise.resolve(
      Response.json({
        id: "run-1",
        status: "COMPLETED",
        createdAt: localNoon(2026, 11, 24),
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
            durationMs: 1000,
            createdAt: localNoon(2026, 12, 1),
            auditPrompt: { domain: "ACCESSIBILITY", name: "Accessibility" },
            severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 3, LOW: 0, INFO: 0 },
            hiddenCount: 0,
          },
        ],
      })
    );
  }) as typeof fetch;
}

function row(title: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(title) });
}

describe("domain page re-audit labels", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({ runSlug: "2026-11-24", domain: "accessibility" });
  });

  it("shows New or Still there on each finding the endpoint labels", async () => {
    const body: DomainFindingLabelsResponse = {
      labels: {
        "f-kept": { kind: "STILL_THERE", since: localNoon(2026, 11, 24), orEarlier: false },
        "f-old": { kind: "STILL_THERE", since: localNoon(2026, 11, 29), orEarlier: true },
        "f-new": { kind: "NEW" },
      },
    };
    serve(() => Promise.resolve(Response.json(body)));
    render(<DomainDetailPage />);

    await waitFor(() => expect(row("Low contrast")).toHaveTextContent("✨ New"));
    expect(row("Missing label")).toHaveTextContent("Still there since 24 Nov 2026");
    expect(row("Missing label")).not.toHaveTextContent("or earlier");
    expect(row("Focus ring removed")).toHaveTextContent("Still there since 29 Nov 2026 or earlier");
    expect(global.fetch).toHaveBeenCalledWith(LABELS_URL, expect.anything());
  });

  it("shows no label when the endpoint has none", async () => {
    serve(() => Promise.resolve(Response.json({ labels: {} })));
    render(<DomainDetailPage />);

    await screen.findByRole("button", { name: /Missing label/ });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(LABELS_URL, expect.anything()));
    for (const title of ["Missing label", "Focus ring removed", "Low contrast"]) {
      expect(row(title)).not.toHaveTextContent("✨ New");
      expect(row(title)).not.toHaveTextContent("Still there");
    }
  });

  it("shows no label when the request fails", async () => {
    serve(() => Promise.resolve(Response.json({ error: "boom" }, { status: 500 })));
    render(<DomainDetailPage />);

    await screen.findByRole("button", { name: /Missing label/ });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(LABELS_URL, expect.anything()));
    expect(row("Missing label")).not.toHaveTextContent("Still there");
    expect(row("Low contrast")).not.toHaveTextContent("✨ New");
  });
});
