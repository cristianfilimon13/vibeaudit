/**
 * The stable identity of one checked element.
 *
 * `elementKey = sha256(normalizePath(filePath) + "#" + anchor)`. The anchor is
 * the symbol bound by `$FUNC` / `$NAME` in the inventory rule; without one it
 * is the element's first line, whitespace-collapsed and cut at 120 chars.
 * Never the line number: lines move, the key must not.
 */
import { createHash } from "node:crypto";

import { normalizePath } from "@/lib/audit/lineage/key";

export const ELEMENT_ANCHOR_MAX_CHARS = 120;

/** The metavariables that name an element, in order of preference. */
export const ELEMENT_SYMBOL_METAVARS = ["$FUNC", "$NAME"] as const;

export function normalizeAnchorLine(line: string): string {
  return line.replace(/\s+/g, " ").trim().slice(0, ELEMENT_ANCHOR_MAX_CHARS);
}

export function computeElementKey(input: {
  filePath: string;
  symbol: string | null;
  firstLine: string;
}): string {
  const symbol = input.symbol?.trim();
  const anchor = symbol ? symbol : normalizeAnchorLine(input.firstLine);
  return createHash("sha256")
    .update(`${normalizePath(input.filePath)}#${anchor}`)
    .digest("hex");
}

/** The element's symbol from an Opengrep match's metavariables, if the rule binds one. */
export function symbolFromMetavars(metavars: Record<string, string>): string | null {
  for (const name of ELEMENT_SYMBOL_METAVARS) {
    const value = metavars[name]?.trim();
    if (value) return value;
  }
  return null;
}
