import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

// The parser stores the auditor's "## Summary" section verbatim, and auditors
// often append a severity-count table to it. Its counts are the raw ones, so
// they contradict the refined Severity mix above the card. The stored summary
// stays raw; the readers parse it as GFM and drop the tables at the top level
// of the summary, where the auditor puts that count table, in every valid
// table form (bare rows, single column, mixed outer pipes). A table nested in
// a blockquote, a list or a footnote stays and renders as a real table: taking
// it out of its container would leave holes (an empty box, a renumbered list,
// a citation with no footnote). The summary card drops the tables at render
// time (`remarkDropTables`); the markdown export prints `summaryWithoutTables`.

interface MarkdownNode {
  type: string;
  alt?: string | null;
  value?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

function stripTopLevelTables(tree: MarkdownNode): void {
  tree.children = tree.children?.filter((child) => child.type !== "table");
}

/** Remark plugin: removes the GFM tables at the top level of the tree. */
export function remarkDropTables() {
  return (tree: MarkdownNode) => {
    stripTopLevelTables(tree);
  };
}

// remark-gfm adds the table syntax at parse time, so parse() alone yields the
// same tree that react-markdown renders.
const summaryParser = unified().use(remarkParse).use(remarkGfm);

// Link and footnote definitions render nothing where they stand: a footnote
// shows only through the paragraph that cites it, and that paragraph counts.
const INVISIBLE_NODES = new Set(["definition", "footnoteDefinition"]);
const CONTAINER_NODES = new Set(["blockquote", "list", "listItem"]);

function rendersContent(node: MarkdownNode): boolean {
  if (INVISIBLE_NODES.has(node.type)) return false;
  if (CONTAINER_NODES.has(node.type)) return (node.children ?? []).some(rendersContent);
  return true;
}

// Only the UI turns images into their alt text. The export retains the raw
// Markdown, including a valid image with no description.
function visibleInCard(node: MarkdownNode): boolean {
  if (node.type === "image" || node.type === "imageReference") return !!node.alt?.trim();
  if (node.type === "text") return !!node.value?.trim();
  if (node.type === "break" || INVISIBLE_NODES.has(node.type)) return false;
  if (node.children) return node.children.some(visibleInCard);
  return true;
}

/** True when the summary renders content once its tables are removed. */
export function summaryHasProse(summary: string | null | undefined): boolean {
  if (!summary?.trim()) return false;
  const tree = summaryParser.parse(summary);
  stripTopLevelTables(tree);
  return tree.children.some(visibleInCard);
}

function sourceRange(node: MarkdownNode): { start: number; end: number } {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) {
    throw new Error(`summary-prose: the parsed ${node.type} node has no source offsets`);
  }
  return { start, end };
}

// Markdown ends a line on LF, CR or CRLF.
function lineStart(text: string, offset: number): number {
  return Math.max(text.lastIndexOf("\n", offset - 1), text.lastIndexOf("\r", offset - 1)) + 1;
}

// A blank line joins two runs. When a blank line alone would merge their
// blocks (two lists into one list, two indented code blocks into one, code
// into a list item), an HTML comment keeps them apart: it ends the open block
// and renders nothing.
const RUN_JOIN = "\n\n";
const RUN_SEPARATOR = "\n\n<!-- -->\n\n";

function sameBlockTypes(markdown: string, types: string[]): boolean {
  const parsed = summaryParser.parse(markdown).children.map((node) => node.type);
  return parsed.length === types.length && parsed.every((type, index) => type === types[index]);
}

/**
 * The summary as the markdown export prints it. Each run of blocks between the
 * top-level tables is copied from the auditor's text byte for byte, from the
 * start of its first line (so an indented code block keeps its indent) to the
 * end of its last block. The runs are joined by a blank line, so a paragraph
 * over `---` never turns into a heading, or by `RUN_SEPARATOR` when a blank
 * line would merge two blocks. Null when nothing renders once the tables are
 * gone, so the export omits the section, as the summary card does.
 */
export function summaryWithoutTables(summary: string | null | undefined): string | null {
  if (!summary?.trim()) return null;
  const tree = summaryParser.parse(summary);

  const runs: string[] = [];
  const keptTypes: string[] = [];
  let runStart: number | null = null;
  let runEnd = 0;
  for (const child of tree.children) {
    const { start, end } = sourceRange(child);
    if (child.type === "table") {
      if (runStart !== null) runs.push(summary.slice(runStart, runEnd));
      runStart = null;
      continue;
    }
    runStart ??= lineStart(summary, start);
    runEnd = end;
    keptTypes.push(child.type);
  }
  if (runStart !== null) runs.push(summary.slice(runStart, runEnd));

  stripTopLevelTables(tree);
  if (!tree.children.some(rendersContent)) return null;
  const joined = runs.join(RUN_JOIN);
  return sameBlockTypes(joined, keptTypes) ? joined : runs.join(RUN_SEPARATOR);
}
