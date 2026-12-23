import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MarkdownReport } from "@/components/reports/markdown-report";

describe("MarkdownReport model text", () => {
  it.each([
    ["logo", "/api/projects/x?delete=1"],
    ["diagram", "https://example.com/tracking.png"],
    ["", "/api/health"],
  ])("shows image alt text %j without a loadable image", (alt, src) => {
    const { container } = render(<MarkdownReport content={`![${alt}](${src})`} />);

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[src]")).toBeNull();
    if (alt) expect(screen.getByText(alt)).toBeVisible();
  });

  it("keeps raw HTML inert", () => {
    const html = '<img src="/api/health" onerror="alert(1)">';
    const { container } = render(<MarkdownReport content={html} />);

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(html);
  });

  it("keeps parser metadata off inline and fenced code", () => {
    const { container } = render(
      <MarkdownReport
        content={'Use `safe()` here.\n\n```\nplain()\n```\n\n```typescript\nconst value = 1;\n```'}
      />,
    );

    expect(container.querySelectorAll("code").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelector("[node]")).toBeNull();
    expect(container.textContent).toContain("const value = 1;");
  });

  it("keeps a fragment link in the same tab", () => {
    render(<MarkdownReport content="[Note](#fn-1)" />);
    const link = screen.getByRole("link", { name: "Note" });

    expect(link).toHaveAttribute("href", "#fn-1");
    expect(link).not.toHaveAttribute("target");
  });

  it("opens an external link in a protected new tab", () => {
    render(<MarkdownReport content="[Docs](https://example.com/docs)" />);
    const link = screen.getByRole("link", { name: "Docs" });

    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("preserves GFM footnote targets and accessibility attributes", () => {
    const { container } = render(
      <MarkdownReport content={"See the note.[^1]\n\n[^1]: The note."} />,
    );

    expect(container.querySelector("a[data-footnote-ref]")).toHaveAttribute("aria-describedby");
    expect(container.querySelector("a[data-footnote-backref]")).toHaveAttribute("aria-label");
    for (const link of container.querySelectorAll('a[href^="#"]')) {
      expect(document.getElementById((link.getAttribute("href") ?? "").slice(1))).not.toBeNull();
      expect(link).not.toHaveAttribute("target");
    }
  });

  it("keeps frontmatter hidden and GFM tables rendered", () => {
    const { container } = render(
      <MarkdownReport content={"---\nprivate: metadata\n---\n\n| Severity | Count |\n|---|---|\n| HIGH | 3 |"} />,
    );

    expect(container.querySelector("table")).not.toBeNull();
    expect(container.textContent).toContain("HIGH");
    expect(container.textContent).not.toContain("private: metadata");
  });

  it("keeps ordered list numbering", () => {
    const { container } = render(<MarkdownReport content={"3. Validate\n4. Re-test"} />);

    expect(container.querySelector("ol")).toHaveAttribute("start", "3");
  });

  it("gives multiple reports separate footnote targets", () => {
    const content = "See the note.[^1]\n\n[^1]: The note.";
    const { container } = render(
      <>
        <MarkdownReport content={content} />
        <MarkdownReport content={content} />
      </>,
    );
    const references = [...container.querySelectorAll("a[data-footnote-ref]")];
    const targets = references.map((link) => link.getAttribute("href"));

    expect(references).toHaveLength(2);
    expect(new Set(targets).size).toBe(2);
    for (const report of container.children) {
      const label = report.querySelector("[data-footnote-ref]")?.getAttribute("aria-describedby");
      expect(label).toBeTruthy();
      expect(document.getElementById(label ?? "")).toBe(report.querySelector("h2"));
    }
    for (const target of targets) {
      expect(document.getElementById((target ?? "").slice(1))).not.toBeNull();
    }
  });
});
