import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * MIGRATION-CONVENTIONS.md guard: every migration opens with a documented
 * reverse (`-- DOWN:`) or an explicit `-- FORWARD-ONLY: <reason>`. Four drop
 * migrations once shipped without either header; this keeps the next one from
 * slipping in. The history is squashed into `0001_init`, which has a
 * FORWARD-ONLY header, so no migration predates the convention and the check
 * covers every migration.
 */
const MIGRATIONS = join(process.cwd(), "prisma", "migrations");

const HEADER = /^-- (?:DOWN|FORWARD-ONLY):/;

/** The `-- DOWN:` / `-- FORWARD-ONLY:` line must sit in the leading comment block. */
function hasConventionHeader(sql: string): boolean {
  for (const line of sql.split("\n")) {
    if (HEADER.test(line)) return true;
    if (line.trim() === "" || line.startsWith("--")) continue;
    return false;
  }
  return false;
}

function migrations(): string[] {
  return readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

describe("migration convention headers", () => {
  it("covers the squashed 0001_init migration", () => {
    expect(migrations()).toContain("0001_init");
  });

  it("opens every migration with -- DOWN: or -- FORWARD-ONLY:", () => {
    const offenders = migrations().filter(
      (name) =>
        !hasConventionHeader(readFileSync(join(MIGRATIONS, name, "migration.sql"), "utf8"))
    );

    expect(offenders).toEqual([]);
  });

  // Soft deletes are the rule (CLAUDE.md → Soft deletes). A documented DOWN
  // step that tells the operator to hard-delete a row breaks that rule.
  it("never advises a hard delete in a migration comment", () => {
    const offenders = migrations().filter((name) =>
      readFileSync(join(MIGRATIONS, name, "migration.sql"), "utf8")
        .split("\n")
        .some((line) => line.startsWith("--") && /hard[- ]?delete/i.test(line))
    );

    expect(offenders).toEqual([]);
  });

  it("finds a header after an intro comment block", () => {
    expect(hasConventionHeader("-- Drops X.\n--\n-- DOWN:\n--   ALTER ...\nALTER ...")).toBe(true);
    expect(hasConventionHeader("-- FORWARD-ONLY: erasure\nDROP TABLE x;")).toBe(true);
  });

  it("rejects a migration whose header is missing or sits below the SQL", () => {
    expect(hasConventionHeader("-- Drops X.\nALTER TABLE x DROP COLUMN y;")).toBe(false);
    expect(hasConventionHeader("ALTER TABLE x DROP COLUMN y;\n-- DOWN:\n")).toBe(false);
    expect(hasConventionHeader("-- DOWN without a colon\nALTER ...")).toBe(false);
  });
});
