/**
 * `seedCatalog` against the real DB: idempotent on
 * (catalogId, catalogVersion), and a changed entry under an already seeded
 * version is refused with CatalogImmutableError before anything is written.
 *
 * `seedCatalog` takes a PrismaClient, so this file uses the
 * shared client directly and removes its own FIX-* rows around every test.
 */
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CatalogFileError,
  CatalogImmutableError,
  loadCatalogFiles,
  seedCatalog,
  type CatalogFile,
} from "@/lib/checklist/catalog/load";

import { dbClient } from "../setup";

const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/checklist/catalog");
const FIXTURE_ID_PREFIX = "FIX-";

async function removeFixtureRows() {
  await dbClient.checkCatalogEntry.deleteMany({
    where: { catalogId: { startsWith: FIXTURE_ID_PREFIX } },
  });
}

async function fixtureRows() {
  return dbClient.checkCatalogEntry.findMany({
    where: { catalogId: { startsWith: FIXTURE_ID_PREFIX } },
    orderBy: [{ catalogVersion: "asc" }, { catalogId: "asc" }],
    take: 100,
  });
}

async function loadFixture(): Promise<CatalogFile[]> {
  return loadCatalogFiles(FIXTURE_DIR);
}

function withEntry(
  files: CatalogFile[],
  catalogId: string,
  change: (entry: CatalogFile["entries"][number]) => CatalogFile["entries"][number],
): CatalogFile[] {
  return files.map((file) => ({
    ...file,
    entries: file.entries.map((entry) => (entry.catalogId === catalogId ? change(entry) : entry)),
  }));
}

beforeEach(removeFixtureRows);
afterEach(removeFixtureRows);

describe("seedCatalog", () => {
  it("inserts the fixture once, then reports every entry unchanged", async () => {
    const files = await loadFixture();

    await expect(seedCatalog(dbClient, files)).resolves.toEqual({ inserted: 3, unchanged: 0 });
    await expect(seedCatalog(dbClient, files)).resolves.toEqual({ inserted: 0, unchanged: 3 });

    const rows = await fixtureRows();
    expect(rows.map((row) => [row.catalogId, row.catalogVersion, row.domain, row.active])).toEqual([
      ["FIX-AUTHN-001", 1, "SECURITY", true],
      ["FIX-HDR-001", 1, "SECURITY", false],
      ["FIX-INJ-001", 1, "SECURITY", true],
    ]);
    const injection = rows.find((row) => row.catalogId === "FIX-INJ-001");
    expect(injection).toMatchObject({
      severity: "CRITICAL",
      standardRefs: ["CWE-89", "OWASP-2021-A03"],
      allowedLiterals: ["$queryRawUnsafe", "$executeRawUnsafe"],
      bindingSpec: files[0].entries[1].bindingSpec,
    });
  });

  it("treats a bindingSpec with reordered keys as the same content (JSONB key order)", async () => {
    const files = await loadFixture();
    await seedCatalog(dbClient, files);

    const reordered = withEntry(files, "FIX-AUTHN-001", (entry) => ({
      ...entry,
      bindingSpec: {
        languages: entry.bindingSpec.languages,
        binds: entry.bindingSpec.binds.map((bind) => ({
          hints: Object.fromEntries(Object.entries(bind.hints).reverse()),
          kind: bind.kind,
          name: bind.name,
        })),
      },
    }));

    await expect(seedCatalog(dbClient, reordered)).resolves.toEqual({ inserted: 0, unchanged: 3 });
  });

  it("refuses a changed entry under the same version and writes nothing", async () => {
    const files = await loadFixture();
    await seedCatalog(dbClient, files);

    const changed = withEntry(files, "FIX-AUTHN-001", (entry) => ({
      ...entry,
      severity: "CRITICAL",
    }));
    // A brand-new entry in the same call must not land either: the check runs
    // before the first write.
    changed[0] = {
      ...changed[0],
      entries: [...changed[0].entries, { ...changed[0].entries[0], catalogId: "FIX-NEW-001" }],
    };

    const seeding = seedCatalog(dbClient, changed);
    await expect(seeding).rejects.toBeInstanceOf(CatalogImmutableError);
    await expect(seeding).rejects.toMatchObject({
      catalogId: "FIX-AUTHN-001",
      catalogVersion: 1,
      changedFields: ["severity"],
    });

    const rows = await fixtureRows();
    expect(rows.map((row) => row.catalogId)).not.toContain("FIX-NEW-001");
    expect(rows.find((row) => row.catalogId === "FIX-AUTHN-001")?.severity).toBe("HIGH");
  });

  it("names every changed field, including `active`", async () => {
    const files = await loadFixture();
    await seedCatalog(dbClient, files);

    const changed = withEntry(files, "FIX-HDR-001", (entry) => ({
      ...entry,
      criterion: `${entry.criterion} Also on JSON responses.`,
      active: true,
    }));

    await expect(seedCatalog(dbClient, changed)).rejects.toMatchObject({
      name: "CatalogImmutableError",
      changedFields: ["criterion", "active"],
    });
  });

  it("inserts a changed entry under a new catalog version next to the old one", async () => {
    const files = await loadFixture();
    await seedCatalog(dbClient, files);

    const nextVersion = withEntry(files, "FIX-AUTHN-001", (entry) => ({
      ...entry,
      severity: "CRITICAL",
    })).map((file) => ({ ...file, catalogVersion: 2 }));

    await expect(seedCatalog(dbClient, nextVersion)).resolves.toEqual({ inserted: 3, unchanged: 0 });

    const authn = (await fixtureRows()).filter((row) => row.catalogId === "FIX-AUTHN-001");
    expect(authn.map((row) => [row.catalogVersion, row.severity])).toEqual([
      [1, "HIGH"],
      [2, "CRITICAL"],
    ]);
  });

  it("refuses the same key twice in one call and writes nothing", async () => {
    const files = await loadFixture();
    const twice = [files[0], { ...files[0], domain: "ARCHITECTURE" as const }];

    await expect(seedCatalog(dbClient, twice)).rejects.toBeInstanceOf(CatalogFileError);
    expect(await fixtureRows()).toEqual([]);
  });
});
