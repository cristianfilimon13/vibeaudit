import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";

import { summaryHasProse, summaryWithoutTables } from "@/lib/audit/summary-prose";

const markdownParser = unified().use(remarkParse).use(remarkGfm);

/** The blocks a reader sees: top-level nodes, without the ones that render nothing. */
function renderedBlocks(markdown: string) {
  return markdownParser.parse(markdown).children.filter((node) => node.type !== "html");
}

describe("summaryHasProse", () => {
  it("is true when prose sits next to a table", () => {
    expect(summaryHasProse("Prose.\n\n| Severity | Count |\n|---|---|\n| HIGH | 3 |")).toBe(true);
  });

  it("is false for an empty summary", () => {
    expect(summaryHasProse(null)).toBe(false);
    expect(summaryHasProse(undefined)).toBe(false);
    expect(summaryHasProse("   \n  ")).toBe(false);
  });

  it("is false when the summary is only tables", () => {
    expect(summaryHasProse("| Severity | Count |\n|---|---|\n| HIGH | 2 |")).toBe(false);
    expect(summaryHasProse("Severity\n|---|\nHIGH\nLOW")).toBe(false);
  });

  it("is true when a table sits inside a blockquote", () => {
    expect(summaryHasProse("> | Severity | Count |\n> |---|---|\n> | HIGH | 3 |")).toBe(true);
  });

  it("is false when only tables and definitions are left", () => {
    expect(summaryHasProse("| a |\n|---|\n| b |\n\n[docs]: https://example.com")).toBe(false);
    expect(summaryHasProse("| a |\n|---|\n| b |\n\n[^1]: A note nobody cites.")).toBe(false);
  });

  it("is true when a paragraph cites a footnote", () => {
    expect(summaryHasProse("See the note.[^1]\n\n[^1]: The note.")).toBe(true);
  });

  it("keeps a prose line that only mentions a pipe", () => {
    expect(summaryHasProse("The parser splits on `a | b` and never escapes it.")).toBe(true);
  });
});

describe("summaryWithoutTables", () => {
  const table = "| Severity | Count |\n|---|---|\n| HIGH | 3 |";

  it("keeps a thematic break after a table from turning the paragraph into a heading", () => {
    expect(summaryWithoutTables(`Intro.\n\n${table}\n---`)).toBe("Intro.\n\n---");
  });

  it("keeps the indentation of an indented code block after a leading table", () => {
    expect(summaryWithoutTables(`${table}\n\n    const x = 1;`)).toBe("    const x = 1;");
  });

  it("finds the line start on bare CR line endings, so the table is not copied back", () => {
    const crTable = "| Severity | Count |\r|---|---|\r| HIGH | 3 |";
    expect(summaryWithoutTables(`Intro.\r\r${crTable}\r\rOutro.`)).toBe("Intro.\n\nOutro.");
  });

  it("keeps two ordered lists that a table separated as two lists", () => {
    const blocks = renderedBlocks(summaryWithoutTables(`1. one\n\n${table}\n\n7. seven`) ?? "");
    expect(blocks.map((node) => node.type)).toEqual(["list", "list"]);
    expect(blocks[1]).toMatchObject({ start: 7 });
  });

  it("keeps two indented code blocks that a table separated as two blocks", () => {
    const blocks = renderedBlocks(summaryWithoutTables(`    one\n\n${table}\n\n    two`) ?? "");
    expect(blocks).toMatchObject([
      { type: "code", value: "one" },
      { type: "code", value: "two" },
    ]);
  });

  it("keeps indented code after a list out of the list item", () => {
    const blocks = renderedBlocks(summaryWithoutTables(`- item\n\n${table}\n\n    code`) ?? "");
    expect(blocks.map((node) => node.type)).toEqual(["list", "code"]);
  });
});
