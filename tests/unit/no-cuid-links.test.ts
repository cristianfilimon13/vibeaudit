import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Stale-link guard: user-facing `/projects/...` and `/runs/...` URLs must
 * be built from slugs, never from a cuid (`something.id`). Internal `/api/...`
 * calls legitimately stay on the cuid, so those are excluded.
 *
 * Mirrors this grep:
 *   grep -rE "/projects/\$\{[^}]*\.id\}|/runs/\$\{[^}]*\.id\}" src | grep -v /api/
 */
const SRC = join(process.cwd(), "src");

// A user-facing project/run URL segment fed by a `.id` expression, NOT preceded
// by `/api` (which marks an internal endpoint that correctly uses the cuid).
const CUID_LINK = /(?<!\/api)\/(?:projects|runs)\/\$\{[^}]*\.id\}/;

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "generated") continue; // Prisma client output
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("stale-link guard", () => {
  it("has no user-facing /projects or /runs link built from a cuid", () => {
    const offenders: string[] = [];
    for (const file of collectFiles(SRC)) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        // Skip lines whose match is an /api/ endpoint.
        if (CUID_LINK.test(line) && !/\/api\/(?:projects|runs)\//.test(line)) {
          offenders.push(
            `${file.replace(process.cwd() + "/", "")}:${index + 1}  ${line.trim()}`
          );
        }
      });
    }
    expect(offenders, `Found cuid-based links:\n${offenders.join("\n")}`).toEqual(
      []
    );
  });
});
