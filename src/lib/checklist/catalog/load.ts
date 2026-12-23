/**
 * Catalog YAML in the repo → `check_catalog_entries` in the DB.
 *
 * `loadCatalogFiles` reads and validates every `*.yaml` in the catalog directory.
 * `seedCatalog` writes the entries, idempotent on (catalogId, catalogVersion):
 * an existing row with the same content is left alone, a new key is inserted,
 * and an existing row with DIFFERENT content is refused with
 * `CatalogImmutableError` — a changed entry needs a new catalog version, never
 * an in-place edit. `npm run db:seed` calls both (prisma/seed.ts).
 * Later code binds to these names and signatures.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parse as parseYaml } from "yaml";

import type { PrismaClient } from "@/generated/prisma";

import { catalogFileSchema, type CatalogEntryInput, type CatalogFile } from "./schema";

export type { CatalogEntryInput, CatalogFile } from "./schema";

/** Where the catalog lives in the repo; the seed runs from the repo root. */
export const DEFAULT_CATALOG_DIR = path.join("prisma", "checklist-catalog");

/**
 * A catalog file cannot be read as a valid catalog, or the set of files is
 * inconsistent. `filePath` is null when no single file is to blame.
 */
export class CatalogFileError extends Error {
  constructor(
    public readonly filePath: string | null,
    message: string,
  ) {
    super(filePath ? `${filePath}: ${message}` : message);
    this.name = "CatalogFileError";
  }
}

/** An entry already seeded under this catalog version has different content. */
export class CatalogImmutableError extends Error {
  constructor(
    public readonly catalogId: string,
    public readonly catalogVersion: number,
    public readonly changedFields: string[],
  ) {
    super(
      `Catalog entry ${catalogId} v${catalogVersion} is already seeded with different ` +
        `content (${changedFields.join(", ")}). Catalog entries are immutable: bump ` +
        `catalogVersion to change one (prisma/checklist-catalog/README.md).`,
    );
    this.name = "CatalogImmutableError";
  }
}

/**
 * Read and validate every `*.yaml` file in `dir` (sorted by name, so the result
 * is deterministic). The catalog is versioned as a whole: every file must carry
 * the same `catalogVersion`, and one domain lives in exactly one file.
 */
export async function loadCatalogFiles(dir: string = DEFAULT_CATALOG_DIR): Promise<CatalogFile[]> {
  const names = (await fs.readdir(dir, { withFileTypes: true }))
    .filter((dirent) => dirent.isFile() && dirent.name.endsWith(".yaml"))
    .map((dirent) => dirent.name)
    .sort();

  const files: CatalogFile[] = [];
  const domainFile = new Map<string, string>();
  const catalogIdFile = new Map<string, string>();

  for (const name of names) {
    const filePath = path.join(dir, name);
    const file = parseCatalogFile(filePath, await fs.readFile(filePath, "utf8"));

    const first = files[0];
    if (first && file.catalogVersion !== first.catalogVersion) {
      throw new CatalogFileError(
        filePath,
        `catalogVersion ${file.catalogVersion} differs from ${first.catalogVersion} in ` +
          `${names[0]}; the catalog is versioned as a whole, bump every file together`,
      );
    }
    const other = domainFile.get(file.domain);
    if (other) {
      throw new CatalogFileError(filePath, `domain ${file.domain} is already defined in ${other}`);
    }
    domainFile.set(file.domain, name);
    for (const entry of file.entries) {
      const owner = catalogIdFile.get(entry.catalogId);
      if (owner) {
        throw new CatalogFileError(
          filePath,
          `catalogId ${entry.catalogId} is already defined in ${owner}`,
        );
      }
      catalogIdFile.set(entry.catalogId, name);
    }
    files.push(file);
  }

  return files;
}

function parseCatalogFile(filePath: string, source: string): CatalogFile {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    throw new CatalogFileError(
      filePath,
      `invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsed = catalogFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new CatalogFileError(filePath, `does not match the catalog schema: ${issues}`);
  }
  return parsed.data;
}

type CatalogRow = {
  catalogId: string;
  catalogVersion: number;
  domain: CatalogFile["domain"];
  intent: string;
  criterion: string;
  severity: CatalogEntryInput["severity"];
  standardRefs: string[];
  bindingSpec: CatalogEntryInput["bindingSpec"];
  fallbackQuestion: string;
  allowedLiterals: string[];
  active: boolean;
};

/** The columns that make up an entry's content; any difference is a change. */
const CONTENT_FIELDS = [
  "domain",
  "intent",
  "criterion",
  "severity",
  "standardRefs",
  "bindingSpec",
  "fallbackQuestion",
  "allowedLiterals",
  "active",
] as const satisfies ReadonlyArray<keyof CatalogRow>;

function toRow(file: CatalogFile, entry: CatalogEntryInput): CatalogRow {
  return {
    catalogId: entry.catalogId,
    catalogVersion: file.catalogVersion,
    domain: file.domain,
    intent: entry.intent,
    criterion: entry.criterion,
    severity: entry.severity,
    standardRefs: entry.standardRefs,
    bindingSpec: entry.bindingSpec,
    fallbackQuestion: entry.fallbackQuestion,
    allowedLiterals: entry.allowedLiterals,
    active: entry.active ?? true,
  };
}

const rowKey = (catalogId: string, catalogVersion: number) => `${catalogId}@${catalogVersion}`;

/**
 * Seed the catalog entries of `files`. Every existing key is checked BEFORE the
 * first write, so a refused seed writes nothing. Concurrent seeds are safe:
 * the insert skips keys another seed created meanwhile.
 */
export async function seedCatalog(
  db: PrismaClient,
  files: CatalogFile[],
): Promise<{ inserted: number; unchanged: number }> {
  const rows = files.flatMap((file) => file.entries.map((entry) => toRow(file, entry)));

  const byKey = new Map<string, CatalogRow>();
  for (const row of rows) {
    const key = rowKey(row.catalogId, row.catalogVersion);
    if (byKey.has(key)) {
      throw new CatalogFileError(
        null,
        `catalog entry ${row.catalogId} appears twice under catalogVersion ${row.catalogVersion}`,
      );
    }
    byKey.set(key, row);
  }

  const idsByVersion = new Map<number, string[]>();
  for (const row of rows) {
    const ids = idsByVersion.get(row.catalogVersion) ?? [];
    ids.push(row.catalogId);
    idsByVersion.set(row.catalogVersion, ids);
  }

  let unchanged = 0;
  const seeded = new Set<string>();
  for (const [catalogVersion, catalogIds] of idsByVersion) {
    const existing = await db.checkCatalogEntry.findMany({
      where: { catalogVersion, catalogId: { in: catalogIds } },
      take: catalogIds.length,
    });
    for (const current of existing) {
      const key = rowKey(current.catalogId, current.catalogVersion);
      const wanted = byKey.get(key);
      if (!wanted) continue;
      const changedFields = CONTENT_FIELDS.filter(
        (field) => !isDeepStrictEqual(current[field], wanted[field]),
      );
      if (changedFields.length > 0) {
        throw new CatalogImmutableError(current.catalogId, current.catalogVersion, changedFields);
      }
      seeded.add(key);
      unchanged += 1;
    }
  }

  const toInsert = rows.filter((row) => !seeded.has(rowKey(row.catalogId, row.catalogVersion)));
  if (toInsert.length === 0) {
    return { inserted: 0, unchanged };
  }

  const created = await db.checkCatalogEntry.createMany({
    data: toInsert,
    skipDuplicates: true,
  });
  return { inserted: created.count, unchanged };
}
