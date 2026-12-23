import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { GradePill } from "@/components/redesign/primitives/grade-pill";

// A11y H-03 (2026-12-01 audit): the letter on A, B, E and F was under 4.5:1.
// The ratios come from the brand tokens, so a token change is checked too.

const css = readFileSync(join(process.cwd(), "src/app/globals.css"), "utf8");

/** The relative luminance of a `#RRGGBB` brand token. */
function luminance(token: string): number {
  const hex = new RegExp(`--${token}:\\s*#([0-9A-Fa-f]{6});`).exec(css)?.[1];
  expect(hex, `--${token} is not a hex token`).toBeDefined();
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex!.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("GradePill letter contrast", () => {
  it.each(["A", "B", "C", "D", "E", "F"])("grade %s is at least 4.5:1", (grade) => {
    const { container } = render(<GradePill grade={grade} size="sm" />);
    const classes = (container.firstChild as HTMLElement).className;
    const fill = /\bbg-(grade-[a-f])\b/.exec(classes)![1];
    const text = /\btext-(ink-\d+)\b/.exec(classes)![1];

    expect(contrast(fill, text)).toBeGreaterThanOrEqual(4.5);
  });
});
