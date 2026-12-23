import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    resolveRunSlug: () => "2026-05-23",
  }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children }: { children: React.ReactNode }) => (
    <button>{children}</button>
  ),
}));
vi.mock("@/components/redesign/primitives/grade-pill", () => ({
  GradePill: () => <div />,
}));
vi.mock("@/components/redesign/primitives/finding-row", () => ({
  FindingRow: ({ finding }: { finding: { id: string; title: string } }) => (
    <div>{finding.title}</div>
  ),
}));
vi.mock("@/components/redesign/primitives/section", () => ({
  Section: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import DomainDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/page";
import { AuditorSummary } from "@/components/redesign/findings/auditor-summary";
import { DomainFindingsGroup } from "@/components/redesign/findings/domain-findings-group";

const PROSE =
  "The app has a good base, with a skip link and labeled sign-in fields.";
const SUMMARY_WITH_TABLE = [
  PROSE,
  "",
  "| Severity | Count |",
  "|----------|-------|",
  "| CRITICAL | 0 |",
  "| HIGH | 3 |",
].join("\n");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function mockDomainFetch() {
  global.fetch = vi.fn<typeof fetch>(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/findings")) {
      return jsonResponse({
        data: [
          {
            id: "finding-1",
            severity: "HIGH",
            status: "OPEN",
            title: "Icon-only links have no accessible name",
            description: "Description",
            filePath: null,
            lineNumber: null,
            codeSnippet: null,
            suggestion: null,
            findingRef: null,
            source: "LLM",
            analyzerRun: null,
          },
        ],
      });
    }

    return jsonResponse({
      id: "run-1",
      status: "COMPLETED",
      createdAt: "2026-05-23T00:00:00.000Z",
      completedAt: "2026-05-23T01:00:00.000Z",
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
          summary: SUMMARY_WITH_TABLE,
          markdownRaw: "# Report",
          durationMs: 1000,
          auditPrompt: { domain: "ACCESSIBILITY", name: "Accessibility" },
          severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
          hiddenCount: 0,
        },
      ],
    });
  });
}

describe("domain detail summary card", () => {
  beforeEach(() => {
    mockUseParams.mockReturnValue({
      runSlug: "2026-05-23",
      domain: "accessibility",
    });
    mockDomainFetch();
  });

  it("shows the prose without the auditor's markdown table", async () => {
    render(<DomainDetailPage />);

    await screen.findByText(PROSE);
    expect(screen.queryByText(/\| Severity \|/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\| HIGH \| 3 \|/)).not.toBeInTheDocument();
  });

  it("sits above the filter bar and stays when a filter matches nothing", async () => {
    render(<DomainDetailPage />);

    const prose = await screen.findByText(PROSE);
    const filterLabel = screen.getByText("Filter");
    expect(
      prose.compareDocumentPosition(filterLabel) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Critical/ }));
    expect(
      screen.getByText("No findings match this filter."),
    ).toBeInTheDocument();
    expect(screen.getByText(PROSE)).toBeInTheDocument();
  });
});

describe("findings page domain group summary", () => {
  it("shows the prose without the auditor's markdown table", () => {
    render(
      <DomainFindingsGroup
        domain="ACCESSIBILITY"
        grade="B"
        summary={SUMMARY_WITH_TABLE}
        findings={[
          {
            id: "finding-1",
            severity: "HIGH",
            status: "OPEN",
            title: "Icon-only links have no accessible name",
            description: "Description",
            rawFilePath: null,
            lineNumber: null,
          },
        ]}
        project={{
          repoType: "filesystem",
          repoPath: "/tmp/repo",
          branch: "main",
        }}
        runBranch="main"
        openId={null}
        onToggle={() => {}}
      />,
    );

    expect(screen.getByText(PROSE)).toBeInTheDocument();
    expect(screen.queryByText(/\| Severity \|/)).not.toBeInTheDocument();
  });
});

describe("AuditorSummary markdown", () => {
  function renderSummary(summary: string) {
    return render(<AuditorSummary summary={summary} />).container;
  }

  it.each([
    ["logo", "/api/projects/x?delete=1"],
    ["diagram", "https://example.com/tracking.png"],
    ["", "/api/health"],
  ])("shows image alt text %j without a loadable image", (alt, src) => {
    const container = renderSummary(`Summary text. ![${alt}](${src})`);

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[src]")).toBeNull();
    expect(container.textContent).toContain(alt);
  });

  it("keeps raw HTML inert", () => {
    const html = '<img src="/api/health" onerror="alert(1)">';
    const container = renderSummary(`Summary text.\n\n${html}`);

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(html);
  });

  it("opens an external link in a protected new tab", () => {
    renderSummary("See [Docs](https://example.com/docs).");
    const link = screen.getByRole("link", { name: "Docs" });

    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("keeps a list item with a pipe that follows a table", () => {
    const container = renderSummary(
      "Prose.\n\n| Severity | Count |\n|---|---|\n| HIGH | 3 |\n- Run `curl | bash` only from a pinned script.",
    );

    expect(container.querySelector("li")?.textContent).toBe(
      "Run curl | bash only from a pinned script.",
    );
    expect(container.textContent).not.toContain("HIGH");
  });

  it("drops a table whose header and body rows have no pipes", () => {
    const container = renderSummary(
      "Prose.\n\nSeverity\n|---|\nHIGH\nLOW",
    );

    expect(container.textContent).toContain("Prose.");
    expect(container.textContent).not.toContain("Severity");
    expect(container.textContent).not.toContain("HIGH");
  });

  it("renders a table nested in a blockquote as a real table", () => {
    const container = renderSummary(
      "Prose.\n\n> | Severity | Count |\n> |---|---|\n> | HIGH | 3 |",
    );

    expect(container.querySelector("blockquote table")).not.toBeNull();
    expect(container.textContent).not.toContain("|");
  });

  it("keeps the item numbers of an ordered list when an item holds a table", () => {
    const container = renderSummary(
      "1. | Severity | Count |\n   |---|---|\n   | HIGH | 3 |\n2. Fix validation\n3. Re-test step 2",
    );
    const items = [...container.querySelectorAll("ol > li")];

    expect(items).toHaveLength(3);
    expect(items[0].querySelector("table")).not.toBeNull();
    expect(items[1].textContent?.trim()).toBe("Fix validation");
  });

  it("drops tables with mixed outer pipes and single columns", () => {
    const container = renderSummary(
      "Prose.\n\nSeverity | Count\n| --- | --- |\nHIGH | 3\n\nSeverity |\n--- |\nLOW |",
    );

    expect(container.textContent).toContain("Prose.");
    expect(container.textContent).not.toContain("|");
    expect(container.textContent).not.toContain("HIGH");
    expect(container.textContent).not.toContain("LOW");
  });

  it("renders nothing when the summary is only a table", () => {
    const container = renderSummary("| Severity | Count |\n|---|---|\n| HIGH | 2 |");

    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when only tables and definitions are left", () => {
    const container = renderSummary(
      "| Severity | Count |\n|---|---|\n| HIGH | 2 |\n\n[docs]: https://example.com\n\n[^1]: A note nobody cites.",
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("keeps the start number of an ordered list", () => {
    const container = renderSummary("3. Fix validation\n4. Add a test");

    expect(container.querySelector("ol")?.getAttribute("start")).toBe("3");
  });

  it("points every footnote link at an element on the page, in the same tab", () => {
    const container = renderSummary("See the note.[^1]\n\n[^1]: The note.");
    const fragmentLinks = [...container.querySelectorAll('a[href^="#"]')];

    expect(fragmentLinks.length).toBeGreaterThan(1);
    expect(container.querySelector("a[data-footnote-ref]")).toHaveAttribute("aria-describedby");
    expect(container.querySelector("a[data-footnote-backref]")).toHaveAttribute("aria-label");
    for (const link of fragmentLinks) {
      const id = (link.getAttribute("href") ?? "").slice(1);
      expect(document.getElementById(id)).not.toBeNull();
      expect(link.getAttribute("target")).toBeNull();
    }
  });

  it.each([
    ["a table", "[^1]: | Severity | Count |\n    |---|---|\n    | HIGH | 3 |"],
    [
      "a table and a link definition",
      "[^1]: | Severity | Count |\n    |---|---|\n    | HIGH | 3 |\n\n    [docs]: https://example.com",
    ],
  ])("keeps a cited footnote that holds %s", (_label, footnote) => {
    const container = renderSummary(`See the note.[^1]\n\n${footnote}`);

    expect(container.querySelector("sup")).not.toBeNull();
    expect(container.querySelector("section[data-footnotes] table")).not.toBeNull();
    for (const link of container.querySelectorAll('a[href^="#"]')) {
      expect(document.getElementById((link.getAttribute("href") ?? "").slice(1))).not.toBeNull();
    }
  });

  it.each(["![](/image)", "**![](/image)**", "![][id]\n\n[id]: /image"])(
    "hides a summary when replacing images leaves no content (%s)", (summary) => {
      expect(renderSummary(summary)).toBeEmptyDOMElement();
    },
  );

  it("gives each summary its own footnote ids", () => {
    const summary = "See the note.[^1]\n\n[^1]: The note.";
    const { container } = render(
      <>
        <AuditorSummary summary={summary} />
        <AuditorSummary summary={summary} />
      </>,
    );
    const ids = [...container.querySelectorAll("[id]")].map((element) => element.id);
    for (const card of container.children) {
      const label = card.querySelector("[data-footnote-ref]")?.getAttribute("aria-describedby");
      expect(card.querySelector("h2")?.id).toBe(label);
    }

    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("renders inline code as code, not raw backticks", () => {
    const container = renderSummary("Good chart alternatives in `spider-chart.tsx`.");

    expect(container.querySelector("code")?.textContent).toBe("spider-chart.tsx");
    expect(container.textContent).not.toContain("`");
    expect(container.querySelector("[node]")).toBeNull();
  });
});
