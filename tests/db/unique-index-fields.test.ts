import { describe, expect, it } from "vitest";

import { uniqueIndexFields } from "@/lib/prisma-errors";

import { dbClient } from "./setup";

// `@prisma/adapter-pg` 7.10 names only the index of a unique violation, and
// `uniqueIndexFields` reads the columns from that name. Every unique index in the
// schema must map to its real columns, or a slug race is never retried and a name
// conflict reads as a generic one. A new partial index with its own name needs a
// row in NAMED_UNIQUE_INDEX_FIELDS.

interface UniqueIndexRow {
  table: string;
  index: string;
  columns: string[];
}

describe("unique index columns", () => {
  it("every unique index in the schema maps to its real columns", async () => {
    const rows = await dbClient.$queryRaw<UniqueIndexRow[]>`
      SELECT t.relname AS "table",
             i.relname AS "index",
             array_agg(a.attname::text ORDER BY k.ord) AS "columns"
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      CROSS JOIN LATERAL unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      WHERE n.nspname = current_schema()
        AND x.indisunique
        AND NOT x.indisprimary
        AND t.relname <> '_prisma_migrations'
      GROUP BY t.relname, i.relname
      ORDER BY t.relname, i.relname
    `;

    expect(rows.length).toBeGreaterThan(0);
    const mapped = rows.map((row) => ({
      index: row.index,
      columns: uniqueIndexFields(row.table, row.index),
    }));
    expect(mapped).toEqual(rows.map((row) => ({ index: row.index, columns: row.columns })));
  });
});
