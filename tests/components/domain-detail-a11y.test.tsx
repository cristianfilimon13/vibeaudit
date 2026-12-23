import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A11y audit 2026-11-28, domain page: M-03 (loading, empty and busy states are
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

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";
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

function makeFinding(id: string, title: string) {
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
    category: "General",
    source: "LLM",
    analyzerRun: null,
  };
}

function serve(findings: ReturnType<typeof makeFinding>[]) {
  global.fetch = vi.fn().mockImplementation((input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH") {
      // The PATCH never settles: the page stays in its "marking resolved" state.
      return new Promise<Response>(() => {});
    }
    if (url.includes("/audit-one")) {
      return Promise.resolve({ ok: true, json: async () => ({ status: "idle" }) });
    }
    if (url.includes("/findings")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: findings }) });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        id: "run-1",
        status: "COMPLETED",
        createdAt: "2026-11-28T00:00:00.000Z",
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
            grade: "B",
            score: 85,
            markdownRaw: "# Report",
            durationMs: 1000,
            auditPrompt: { domain: "SECURITY", name: "Security" },
            severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
            hiddenCount: 0,
          },
        ],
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
  mockUseParams.mockReturnValue({ runSlug: "2026-11-28", domain: "security" });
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

describe("domain page loading state", () => {
  it("announces what is loading", () => {
    global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    render(<DomainDetailPage />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading domain");
  });
});

describe("domain page announcements", () => {
  it("announces the empty filter state as a status", async () => {
    serve([]);
    render(<DomainDetailPage />);
    const empty = await screen.findByText("No findings match this filter.");
    expect(empty.closest('[role="status"]')).not.toBeNull();
  });

  it("announces that a finding is being marked resolved", async () => {
    serve([makeFinding("finding-1", "Visible finding")]);
    render(<DomainDetailPage />);

    fireEvent.click(await screen.findByRole("button", { name: /visible finding/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^mark resolved$/i }));

    const busy = await screen.findByText("Marking finding resolved…");
    expect(busy.closest('[role="status"]')).not.toBeNull();
  });
});

describe("domain page filter counts", () => {
  it("shows the counts without opacity", async () => {
    serve([makeFinding("finding-1", "Visible finding")]);
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: /visible finding/i });

    const chips = screen
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("aria-pressed") && /\(\d+\)/.test(button.textContent ?? ""));
    expect(chips.length).toBeGreaterThanOrEqual(6);
    for (const chip of chips) {
      expect(chip.querySelector('[class*="opacity-"]')).toBeNull();
    }
  });
});

describe("domain page hash navigation", () => {
  async function openAt(hash: string) {
    window.location.hash = hash;
    serve([makeFinding("finding-1", "Visible finding"), makeFinding("finding-2", "Other finding")]);
    render(<DomainDetailPage />);
    await waitFor(() => expect(scrollCalls).toHaveLength(1));
  }

  it("scrolls to the finding and focuses its disclosure button", async () => {
    await openAt("#finding-finding-2");

    expect(scrollCalls[0].id).toBe("finding-finding-2");
    const toggle = screen.getByRole("button", { name: /other finding/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveFocus();
  });

  it("does not move focus when the URL has no finding hash", async () => {
    serve([makeFinding("finding-1", "Visible finding")]);
    render(<DomainDetailPage />);
    const toggle = await screen.findByRole("button", { name: /visible finding/i });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(toggle).not.toHaveFocus();
    expect(scrollCalls).toHaveLength(0);
  });

  it("scrolls without animation when the user asks for reduced motion", async () => {
    stubReducedMotion(true);
    await openAt("#finding-finding-1");
    expect(scrollCalls[0].options).toMatchObject({ behavior: "auto", block: "center" });
  });

  it("scrolls smoothly otherwise", async () => {
    stubReducedMotion(false);
    await openAt("#finding-finding-1");
    expect(scrollCalls[0].options).toMatchObject({ behavior: "smooth", block: "center" });
  });

  it("moves focus to a finding the user picks in the sidebar", async () => {
    // A sidebar link navigates with history.pushState: no hashchange, and the
    // findings count does not change. The page hears about it from the slot.
    serve([makeFinding("finding-1", "Visible finding"), makeFinding("finding-2", "Other finding")]);
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: /other finding/i });

    act(() => lastSidebarFindings().onSelectFinding?.("finding-2"));

    await waitFor(() => expect(scrollCalls.at(-1)?.id).toBe("finding-finding-2"));
    const toggle = screen.getByRole("button", { name: /other finding/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveFocus();
  });

  it("shows a picked finding that the severity filter hides", async () => {
    serve([
      makeFinding("finding-1", "Visible finding"),
      { ...makeFinding("finding-2", "Quiet finding"), severity: "LOW" },
    ]);
    render(<DomainDetailPage />);
    await screen.findByRole("button", { name: /quiet finding/i });
    const highChip = screen
      .getAllByRole("button")
      .find((button) => button.hasAttribute("aria-pressed") && /^high/i.test(button.textContent ?? ""));
    if (!highChip) throw new Error("no High filter chip");
    fireEvent.click(highChip);
    expect(screen.queryByRole("button", { name: /quiet finding/i })).toBeNull();

    act(() => lastSidebarFindings().onSelectFinding?.("finding-2"));

    const toggle = await screen.findByRole("button", { name: /quiet finding/i });
    await waitFor(() => expect(toggle).toHaveFocus());
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("moves focus again when the user picks the finding the URL already named", async () => {
    await openAt("#finding-finding-2");
    screen.getByRole("button", { name: /visible finding/i }).focus();
    const scrolled = scrollCalls.length;

    act(() => lastSidebarFindings().onSelectFinding?.("finding-2"));

    await waitFor(() => expect(scrollCalls.length).toBeGreaterThan(scrolled));
    expect(screen.getByRole("button", { name: /other finding/i })).toHaveFocus();
  });
});
