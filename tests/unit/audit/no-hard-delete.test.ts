import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

// Regression guard for the no-hard-delete invariant.
// Soft-delete is the project-wide rule for Finding/AuditResult; any reintroduced
// hard-delete on a live row destroys lineage. This static guard fails the build if
// a `prisma.finding.delete*` / `prisma.auditResult.delete*` call reappears under
// src/. It needs no real DB.

const SRC = join(__dirname, "..", "..", "..", "src");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      // Skip the generated Prisma client — it legitimately defines delete methods.
      if (entry === "generated") continue;
      out.push(...walk(full));
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

// Matches prisma.finding.delete( / .deleteMany( and the auditResult equivalents,
// allowing any receiver (prisma, tx, db) before the model.
const HARD_DELETE = /\b\w+\.(finding|auditResult)\.delete(Many)?\s*\(/;

describe("no hard-delete of Finding/AuditResult", () => {
  const files = walk(SRC);

  it("scans a non-trivial number of source files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("has no prisma.finding/auditResult.delete* call anywhere under src/", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      text.split("\n").forEach((line, i) => {
        if (HARD_DELETE.test(line)) {
          offenders.push(`${file}:${i + 1}  ${line.trim()}`);
        }
      });
    }
    expect(offenders, `hard-delete reintroduced:\n${offenders.join("\n")}`).toEqual(
      []
    );
  });
});
