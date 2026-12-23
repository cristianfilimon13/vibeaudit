import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Cards are flat in the design system: border and `bg-card`, no shadow
 * (`design-system/context.md` → Elevation). The elevation tokens are for
 * floating elements only. The v3 `shadow-frame-v3` utility
 * (`0 20px 60px -10px rgba(0,0,0,.5)`) made every card look like it glows.
 */
const SRC = join(process.cwd(), "src");

const CARD_PRIMITIVES = [
  "src/components/redesign/primitives/section.tsx",
  "src/components/redesign/primitives/compare-summary-tile.tsx",
];

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "generated") continue; // Prisma client output
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("card shadow guard", () => {
  it("no source file defines or uses the v3 frame shadow", () => {
    const offenders: string[] = [];
    for (const file of collectFiles(SRC)) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (line.includes("shadow-frame-v3")) {
            offenders.push(`${relative(process.cwd(), file)}:${index + 1}  ${line.trim()}`);
          }
        });
    }
    expect(offenders, `Found the frame shadow:\n${offenders.join("\n")}`).toEqual([]);
  });

  it.each(CARD_PRIMITIVES)("%s puts no shadow on the card", (path) => {
    const source = readFileSync(join(process.cwd(), path), "utf8");
    expect(source.match(/\bshadow-[\w[-]+/g) ?? []).toEqual([]);
  });
});
