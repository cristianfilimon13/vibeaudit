import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A11y audit 2026-11-28, all-findings page: M-03 (loading and empty states are
// announced), M-08 (hash navigation moves focus), M-09 (no opacity on the
// filter counts) and L-01 (the JS scroll respects reduced motion).

const mockUseParams = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound");
  },
}));

const mockSetContext = vi.hoisted(() => vi.fn());

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: mockSetContext }),
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "project-1",
    projectSlug: "project-1",
    resolveRunId: () => "run-1",
    resolveRunSlug: () => "2026-11-28",
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import AllFindingsPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/findings/page";
import type { SidebarContext } from "@/lib/redesign/sidebar-types";

type SidebarFindingsContext = Extract<SidebarContext, { kind: "findings" }>;

/** The findings context the page last handed to the sidebar. */
function lastSidebarFindings(): SidebarFindingsContext {
  const context = mockSetContext.mock.calls
    .map(([value]) => value as SidebarContext)
    .filter((value): value is SidebarFindingsContext => value.kind === "findings")
    .at(-1);
  if (!context) throw new Error("the page set no findings context");
  return context;
}

function makeFinding(id: string, title: string, category: string) {
  return {
    id,
    severity: "HIGH",
    status: "OPEN",
    title,
    description: `${title} description`,
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    findingRef: null,
    category,
    source: "LLM" as const,
    analyzerRun: null,
    auditResultId: "result-1",
    auditResult: { auditPrompt: { domain: "SECURITY" } },
  };
}

function serve(findings: ReturnType<typeof makeFinding>[]) {
  global.fetch = vi.fn().mockImplementation((input: string | URL) => {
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
        createdAt: "2026-11-28T00:00:00.000Z",
        completedAt: "2026-11-28T01:00:00.000Z",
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
            auditPrompt: { domain: "SECURITY", name: "Security" },
          },
        ],
        liveGrade: null,
      }),
    });
  }) as unknown as typeof fetch;
}

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduce && query === "(prefers-reduced-motion: reduce)",
      media: query,
    }))
  );
}

type ScrollCall = { id: string; options: ScrollIntoViewOptions | undefined };
let scrollCalls: ScrollCall[];

beforeEach(() => {
  mockSetContext.mockClear();
  mockUseParams.mockReturnValue({ runSlug: "2026-11-28" });
  window.location.hash = "";
  scrollCalls = [];
  // jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = function (this: Element, options?: ScrollIntoViewOptions | boolean) {
    scrollCalls.push({
      id: this.id,
      options: typeof options === "object" ? options : undefined,
    });
  };
});

afterEach(() => {
  window.location.hash = "";
  vi.unstubAllGlobals();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

const findings = [
  makeFinding("f-1", "Hardcoded credential in config", "SECURITY"),
  makeFinding("f-2", "Missing rate limit", "SECURITY"),
];

describe("all-findings page announcements", () => {
  it("announces what is loading", () => {
    global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    render(<AllFindingsPage />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading findings");
  });

  it("announces the empty state as a status", async () => {
    serve([]);
    render(<AllFindingsPage />);
    const empty = await screen.findByText("No findings in this run.");
    expect(empty.closest('[role="status"]')).not.toBeNull();
  });
});

describe("all-findings page filter counts", () => {
  it("shows the severity and sub-tag counts without opacity", async () => {
    serve(findings);
    render(<AllFindingsPage />);
    await screen.findByText("Hardcoded credential in config");

    const chips = screen
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("aria-pressed") && /\(\d+\)/.test(button.textContent ?? ""));
    // Six severity chips, "All sub-tags" and the one sub-tag chip.
    expect(chips).toHaveLength(8);
    for (const chip of chips) {
      expect(chip.querySelector('[class*="opacity-"]')).toBeNull();
    }
  });
});

describe("all-findings page hash navigation", () => {
  async function jumpTo(hash: string) {
    serve(findings);
    render(<AllFindingsPage />);
    await screen.findByText("Hardcoded credential in config");
    window.location.hash = hash;
    act(() => {
      window.dispatchEvent(new Event("hashchange"));
    });
    await waitFor(() => expect(scrollCalls.length).toBeGreaterThan(0));
  }

  it("scrolls to the finding and focuses its disclosure button", async () => {
    await jumpTo("#finding-f-2");

    expect(scrollCalls.at(-1)?.id).toBe("finding-f-2");
    const toggle = screen.getByRole("button", { name: /missing rate limit/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveFocus();
  });

  it("does not move focus when the page loads without a finding hash", async () => {
    serve(findings);
    render(<AllFindingsPage />);
    const toggle = await screen.findByRole("button", { name: /hardcoded credential/i });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(toggle).not.toHaveFocus();
    expect(scrollCalls).toHaveLength(0);
  });

  it("scrolls without animation when the user asks for reduced motion", async () => {
    stubReducedMotion(true);
    await jumpTo("#finding-f-1");
    expect(scrollCalls.at(-1)?.options).toMatchObject({ behavior: "auto", block: "center" });
  });

  it("scrolls smoothly otherwise", async () => {
    stubReducedMotion(false);
    await jumpTo("#finding-f-1");
    expect(scrollCalls.at(-1)?.options).toMatchObject({ behavior: "smooth", block: "center" });
  });

  it("moves focus to a finding the user picks in the sidebar", async () => {
    // A sidebar link navigates with history.pushState, which fires no
    // hashchange. The page hears about it from the slot.
    serve(findings);
    render(<AllFindingsPage />);
    await screen.findByText("Hardcoded credential in config");

    act(() => lastSidebarFindings().onSelectFinding?.("f-2"));

    await waitFor(() => expect(scrollCalls.at(-1)?.id).toBe("finding-f-2"));
    const toggle = screen.getByRole("button", { name: /missing rate limit/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveFocus();
  });
});
