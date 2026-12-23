/**
 * The elements a PARTIAL or JUDGED check hands to the judge.
 *
 * The caller brings the element keys (inventory matches for PARTIAL, the
 * `elementSource` files for JUDGED). This module reads the content around each
 * element: the slice of ±40 lines around `lineNumber`, capped at 6 000 chars.
 * `contentHash = sha256(content)` feeds the `JudgedAnswer` cache key, so the
 * content must be a pure function of the file bytes and the line.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { resolveInsideReal, UnsafePathError } from "@/lib/checklist/compile/trial-copy";
import { log } from "@/lib/logger";

export const JUDGE_ELEMENT_CAP = 50;
export const JUDGE_ELEMENT_CONTEXT_LINES = 40;
export const JUDGE_ELEMENT_MAX_CHARS = 6_000;

export type JudgeElement = {
  elementKey: string;
  filePath: string;
  lineNumber: number;
  /** Inclusive, 1-based bounds of the content actually shown to the judge. */
  startLine: number;
  endLine: number;
  /** The slice around the element. Empty when the file could not be read. */
  content: string;
  contentHash: string;
};

export type JudgeElementRef = { elementKey: string; filePath: string; lineNumber: number };
type ElementSlice = Pick<JudgeElement, "content" | "startLine" | "endLine">;

export function hashElementContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function compareElementKeys(a: { elementKey: string }, b: { elementKey: string }): number {
  if (a.elementKey < b.elementKey) return -1;
  if (a.elementKey > b.elementKey) return 1;
  return 0;
}

/**
 * The slice of `source` around 1-based `lineNumber`: ±40 lines, shrunk
 * symmetrically until it fits in 6 000 chars. A single line longer than the cap
 * is cut to the cap.
 */
export function sliceAroundLine(source: string, lineNumber: number): string {
  return sliceWithRange(source, lineNumber).content;
}

function sliceWithRange(source: string, lineNumber: number): ElementSlice {
  if (!source) return { content: "", startLine: 0, endLine: 0 };
  const lines = source.split(/\r?\n/);
  // A final terminator closes the last line. Earlier blank lines are real.
  if (lines.at(-1) === "") lines.pop();
  const target = Math.min(Math.max(lineNumber, 1), Math.max(lines.length, 1)) - 1;

  for (let radius = JUDGE_ELEMENT_CONTEXT_LINES; radius >= 0; radius -= 1) {
    const start = Math.max(0, target - radius);
    const end = Math.min(lines.length, target + radius + 1);
    const slice = lines.slice(start, end).join("\n");
    if (slice.length <= JUDGE_ELEMENT_MAX_CHARS) {
      return { content: slice, startLine: start + 1, endLine: end };
    }
  }

  return {
    content: (lines[target] ?? "").slice(0, JUDGE_ELEMENT_MAX_CHARS),
    startLine: target + 1,
    endLine: target + 1,
  };
}

async function readElementContent(repoPath: string, ref: JudgeElementRef): Promise<ElementSlice> {
  try {
    const absolute = await resolveInsideReal(repoPath, ref.filePath);
    const source = await readFile(absolute, "utf8");
    return sliceWithRange(source, ref.lineNumber);
  } catch (error) {
    // Not swallowed: an unreadable element keeps empty content, which the
    // judge turns into CANNOT_EVALUATE / FILE_SKIPPED without an LLM call.
    log.warn("[ChecklistJudge] element content unreadable", {
      filePath: ref.filePath,
      elementKey: ref.elementKey,
      unsafePath: error instanceof UnsafePathError,
      error: error instanceof Error ? error.message : String(error),
    });
    return { content: "", startLine: 0, endLine: 0 };
  }
}

/**
 * The elements, sorted on `elementKey`, at most 50. Only the kept
 * elements are read from disk. The caller detects the cap from its own input
 * length (`elements.length > JUDGE_ELEMENT_CAP`).
 */
export async function buildJudgeElements(input: {
  repoPath: string;
  elements: Array<{ elementKey: string; filePath: string; lineNumber: number }>;
}): Promise<JudgeElement[]> {
  const kept = [...input.elements].sort(compareElementKeys).slice(0, JUDGE_ELEMENT_CAP);

  const result: JudgeElement[] = [];
  for (const ref of kept) {
    const slice = await readElementContent(input.repoPath, ref);
    result.push({
      elementKey: ref.elementKey,
      filePath: ref.filePath,
      lineNumber: ref.lineNumber,
      ...slice,
      contentHash: hashElementContent(slice.content),
    });
  }
  return result;
}
