import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// A11y M-09 (2026-11-28 audit): muted text on the muted surface was 4.35:1
// in the light theme, under the 4.5:1 that small text needs.

const css = readFileSync(join(process.cwd(), "src/app/globals.css"), "utf8");

/** Every `--name: value;` in the blocks that open with `selector {`. */
function tokens(selector: string): Map<string, string> {
  const out = new Map<string, string>();
  let start = css.indexOf(`\n${selector} {`);
  while (start !== -1) {
    const end = css.indexOf("\n}", start);
    for (const match of css.slice(start, end).matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
      out.set(match[1], match[2].trim());
    }
    start = css.indexOf(`\n${selector} {`, end);
  }
  return out;
}

/**
 * Relative luminance of a grey `oklch(L 0 0)`. With zero chroma, OKLab's
 * l = m = s = L, so each linear sRGB channel is L³.
 */
function greyLuminance(value: string): number {
  const match = /^oklch\(([\d.]+) 0 0\)$/.exec(value);
  expect(match, `${value} is not a grey oklch()`).not.toBeNull();
  return Number(match![1]) ** 3;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [greyLuminance(a), greyLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("--muted-foreground contrast", () => {
  for (const [theme, selector] of [
    ["light", ":root"],
    ["dark", ".dark"],
  ] as const) {
    const t = tokens(selector);
    for (const surface of ["--muted", "--background", "--card"]) {
      it(`is at least 4.5:1 on ${surface} in the ${theme} theme`, () => {
        const ratio = contrast(t.get("--muted-foreground")!, t.get(surface)!);
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});
