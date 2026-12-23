import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// A11y I-01: decorative motion (spinners, pulses, live dots, transitions,
// smooth scroll) kept running for users who ask the OS for reduced motion.

const css = readFileSync(join(process.cwd(), "src/app/globals.css"), "utf8");

function reducedMotionBlock(): string {
  const start = css.indexOf("@media (prefers-reduced-motion: reduce)");
  expect(start, "globals.css has no prefers-reduced-motion rule").toBeGreaterThan(-1);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    if (css[i] === "}") depth -= 1;
    if (depth === 0) return css.slice(open, i + 1);
  }
  throw new Error("unterminated prefers-reduced-motion block");
}

describe("globals.css reduced motion", () => {
  it("stops animations, transitions and smooth scroll for every element", () => {
    const block = reducedMotionBlock();
    expect(block).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{/);
    // 0.01ms, not 0: transitionend and animationend still fire for code that
    // waits on them.
    expect(block).toContain("animation-duration: 0.01ms !important");
    expect(block).toContain("animation-iteration-count: 1 !important");
    expect(block).toContain("transition-duration: 0.01ms !important");
    expect(block).toContain("scroll-behavior: auto !important");
  });
});
