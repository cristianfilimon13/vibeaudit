/**
 * The squashed `0001_init` keeps every partial index.
 *
 * Prisma does not model partial indexes, so they exist only as raw SQL in
 * prisma/migrations/0001_init/migration.sql. A lost partial index raises no
 * error. It only weakens an invariant: two active runs on one project, two live
 * DRAFT checklists, two live findings with one fingerprint.
 *
 * tests/db/fixtures/partial-indexes.json lists every partial index with the
 * predicate pg_indexes returned on a database built from the old migration
 * history, before the squash. This test checks the live schema against it.
 */
import { describe, expect, it } from "vitest";

import fixture from "../fixtures/partial-indexes.json";
import { dbClient } from "../setup";

type ExpectedPartialIndex = {
  index: string;
  table: string;
  predicate: string;
  indexdef: string;
};

type IndexRow = { tablename: string; indexname: string; indexdef: string };

const EXPECTED: ExpectedPartialIndex[] = fixture.indexes;

function predicateOf(indexdef: string): string | null {
  const marker = " WHERE ";
  const at = indexdef.indexOf(marker);
  return at === -1 ? null : indexdef.slice(at + marker.length);
}

describe("0001_init partial indexes", () => {
  it("lists the run slot index and the checklist indexes", () => {
    expect(EXPECTED.map((entry) => entry.index)).toEqual(
      expect.arrayContaining([
        "audit_runs_one_active_per_project",
        "checklist_versions_one_approved_per_project",
        "checklist_versions_one_draft_per_project",
      ]),
    );
  });

  it.each(EXPECTED)("$index exists on $table with its WHERE predicate", async (expected) => {
    const rows = await dbClient.$queryRaw<IndexRow[]>`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ${expected.index}`;

    expect(rows).toHaveLength(1);
    expect(rows[0].tablename).toBe(expected.table);
    expect(predicateOf(rows[0].indexdef)).toBe(expected.predicate);
    expect(rows[0].indexdef).toBe(expected.indexdef);
  });

  it("has no partial index that the fixture does not list", async () => {
    const rows = await dbClient.$queryRaw<IndexRow[]>`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexdef LIKE '% WHERE %'`;

    const live = rows.map((row) => row.indexname).sort();
    const expected = EXPECTED.map((entry) => entry.index).sort();
    expect(live).toEqual(expected);
  });
});
