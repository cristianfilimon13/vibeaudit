/**
 * The catalog file schema and the YAML loader,
 * without a DB. The seed's idempotence and immutability run against the real
 * DB in tests/db/checklist/catalog-seed.test.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CatalogFileError,
  DEFAULT_CATALOG_DIR,
  loadCatalogFiles,
} from "@/lib/checklist/catalog/load";
import { catalogFileSchema } from "@/lib/checklist/catalog/schema";

const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/checklist/catalog");

function validEntry(overrides: Record<string, unknown> = {}) {
  return {
    catalogId: "FIX-TEST-001",
    intent: "A test intent.",
    criterion: "A general criterion.",
    severity: "HIGH",
    standardRefs: ["CWE-862"],
    bindingSpec: {
      binds: [{ name: "apiRoutes", kind: "glob", hints: { nextjs: "app/**/route.ts" } }],
      languages: ["ts"],
    },
    fallbackQuestion: "Does it hold?",
    allowedLiterals: [],
    ...overrides,
  };
}

function validFile(overrides: Record<string, unknown> = {}) {
  return { catalogVersion: 1, domain: "SECURITY", entries: [validEntry()], ...overrides };
}

function issuePaths(input: unknown): string[] {
  const parsed = catalogFileSchema.safeParse(input);
  expect(parsed.success).toBe(false);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
}

describe("catalogFileSchema", () => {
  it("accepts a valid file and keeps `active` optional", () => {
    const parsed = catalogFileSchema.parse(validFile());

    expect(parsed).toEqual(validFile());
    expect(parsed.entries[0]).not.toHaveProperty("active");
  });

  it("trims text fields", () => {
    const parsed = catalogFileSchema.parse(
      validFile({ entries: [validEntry({ criterion: "  General.\n" })] }),
    );

    expect(parsed.entries[0].criterion).toBe("General.");
  });

  it("rejects an unknown key, so a typo cannot silently drop a field", () => {
    expect(issuePaths(validFile({ entries: [validEntry({ severty: "HIGH" })] }))).toEqual([
      "entries.0",
    ]);
    expect(issuePaths(validFile({ version: 2 }))).toEqual([""]);
  });

  it("rejects a severity or domain outside the Prisma enums", () => {
    expect(issuePaths(validFile({ entries: [validEntry({ severity: "SEVERE" })] }))).toEqual([
      "entries.0.severity",
    ]);
    expect(issuePaths(validFile({ domain: "NOT_A_DOMAIN" }))).toEqual(["domain"]);
  });

  it("requires at least one standard reference", () => {
    expect(issuePaths(validFile({ entries: [validEntry({ standardRefs: [] })] }))).toEqual([
      "entries.0.standardRefs",
    ]);
  });

  it("rejects blank required text", () => {
    expect(issuePaths(validFile({ entries: [validEntry({ fallbackQuestion: "   " })] }))).toEqual([
      "entries.0.fallbackQuestion",
    ]);
  });

  it("requires a positive integer catalogVersion", () => {
    expect(issuePaths(validFile({ catalogVersion: 0 }))).toEqual(["catalogVersion"]);
    expect(issuePaths(validFile({ catalogVersion: 1.5 }))).toEqual(["catalogVersion"]);
  });

  it("requires a catalogId like SEC-AUTHZ-001 that fits VarChar(64)", () => {
    expect(issuePaths(validFile({ entries: [validEntry({ catalogId: "sec-authz-001" })] }))).toEqual(
      ["entries.0.catalogId"],
    );
    expect(issuePaths(validFile({ entries: [validEntry({ catalogId: "SECAUTHZ" })] }))).toEqual([
      "entries.0.catalogId",
    ]);
    expect(
      issuePaths(validFile({ entries: [validEntry({ catalogId: `SEC-${"A".repeat(64)}` })] })),
    ).toEqual(["entries.0.catalogId"]);
  });

  it("rejects a duplicate catalogId inside one file", () => {
    expect(issuePaths(validFile({ entries: [validEntry(), validEntry()] }))).toEqual([
      "entries.1.catalogId",
    ]);
  });

  it("validates the binding spec: kind, non-empty hints, unique bind names", () => {
    const bind = { name: "apiRoutes", kind: "glob", hints: { nextjs: "app/**/route.ts" } };

    expect(
      issuePaths(
        validFile({
          entries: [
            validEntry({ bindingSpec: { binds: [{ ...bind, kind: "regex" }], languages: ["ts"] } }),
          ],
        }),
      ),
    ).toEqual(["entries.0.bindingSpec.binds.0.kind"]);

    expect(
      issuePaths(
        validFile({
          entries: [
            validEntry({ bindingSpec: { binds: [{ ...bind, hints: {} }], languages: ["ts"] } }),
          ],
        }),
      ),
    ).toEqual(["entries.0.bindingSpec.binds.0.hints"]);

    expect(
      issuePaths(
        validFile({
          entries: [validEntry({ bindingSpec: { binds: [bind, bind], languages: ["ts"] } })],
        }),
      ),
    ).toEqual(["entries.0.bindingSpec.binds.1.name"]);

    expect(
      issuePaths(
        validFile({ entries: [validEntry({ bindingSpec: { binds: [], languages: ["ts"] } })] }),
      ),
    ).toEqual(["entries.0.bindingSpec.binds"]);
  });
});

describe("loadCatalogFiles", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "checklist-catalog-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(name: string, content: string) {
    writeFileSync(path.join(dir, name), content);
  }

  function yamlFile(opts: { version?: number; domain?: string; ids?: string[] } = {}) {
    const ids = opts.ids ?? ["FIX-TEST-001"];
    const entries = ids
      .map(
        (id) => `  - catalogId: ${id}
    intent: A test intent.
    criterion: A general criterion.
    severity: LOW
    standardRefs: [CWE-862]
    bindingSpec:
      binds:
        - name: apiRoutes
          kind: glob
          hints: { nextjs: "app/**/route.ts" }
      languages: [ts]
    fallbackQuestion: Does it hold?
    allowedLiterals: []
`,
      )
      .join("");
    return `catalogVersion: ${opts.version ?? 1}\ndomain: ${opts.domain ?? "SECURITY"}\nentries:\n${entries}`;
  }

  it("defaults to prisma/checklist-catalog", () => {
    expect(DEFAULT_CATALOG_DIR).toBe(path.join("prisma", "checklist-catalog"));
  });

  it("loads the test fixture through catalogFileSchema", async () => {
    const files = await loadCatalogFiles(FIXTURE_DIR);

    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ catalogVersion: 1, domain: "SECURITY" });
    expect(files[0].entries.map((entry) => entry.catalogId)).toEqual([
      "FIX-AUTHN-001",
      "FIX-INJ-001",
      "FIX-HDR-001",
    ]);
    expect(files[0].entries[2].active).toBe(false);
    expect(files[0].entries[0].bindingSpec.binds[0]).toEqual({
      name: "apiRoutes",
      kind: "glob",
      hints: {
        nextjs: "app/**/route.ts",
        fastify: "**/*.routes.ts",
        python: "**/routes/**/*.py",
      },
    });
  });

  it("reads only *.yaml files, sorted by name", async () => {
    write("security.yaml", yamlFile({ domain: "SECURITY", ids: ["SEC-TEST-001"] }));
    write("architecture.yaml", yamlFile({ domain: "ARCHITECTURE", ids: ["ARC-TEST-001"] }));
    write("README.md", "# not a catalog");
    write("notes.yml", "not: read");

    const files = await loadCatalogFiles(dir);

    expect(files.map((file) => file.domain)).toEqual(["ARCHITECTURE", "SECURITY"]);
  });

  it("returns no files for a directory without YAML", async () => {
    write("README.md", "# only docs");

    await expect(loadCatalogFiles(dir)).resolves.toEqual([]);
  });

  it("names the file when the YAML does not parse", async () => {
    write("broken.yaml", "catalogVersion: [1\n");

    await expect(loadCatalogFiles(dir)).rejects.toThrow(CatalogFileError);
    await expect(loadCatalogFiles(dir)).rejects.toThrow(/broken\.yaml: invalid YAML/);
  });

  it("names the file and the field when the schema fails", async () => {
    write("security.yaml", yamlFile().replace("severity: LOW", "severity: SEVERE"));

    await expect(loadCatalogFiles(dir)).rejects.toThrow(
      /security\.yaml: does not match the catalog schema: entries\.0\.severity/,
    );
  });

  it("refuses files with different catalog versions: the catalog is versioned as a whole", async () => {
    write("a.yaml", yamlFile({ version: 1, domain: "ARCHITECTURE", ids: ["ARC-TEST-001"] }));
    write("b.yaml", yamlFile({ version: 2, domain: "SECURITY", ids: ["SEC-TEST-001"] }));

    await expect(loadCatalogFiles(dir)).rejects.toThrow(
      /b\.yaml: catalogVersion 2 differs from 1/,
    );
  });

  it("refuses two files for the same domain", async () => {
    write("a.yaml", yamlFile({ ids: ["SEC-TEST-001"] }));
    write("b.yaml", yamlFile({ ids: ["SEC-TEST-002"] }));

    await expect(loadCatalogFiles(dir)).rejects.toThrow(
      /b\.yaml: domain SECURITY is already defined in a\.yaml/,
    );
  });

  it("refuses the same catalogId in two files", async () => {
    write("a.yaml", yamlFile({ domain: "ARCHITECTURE", ids: ["SEC-TEST-001"] }));
    write("b.yaml", yamlFile({ domain: "SECURITY", ids: ["SEC-TEST-001"] }));

    await expect(loadCatalogFiles(dir)).rejects.toThrow(
      /b\.yaml: catalogId SEC-TEST-001 is already defined in a\.yaml/,
    );
  });

  it("refuses a YAML map with a duplicate key", async () => {
    const withoutVersion = yamlFile().split("\n").slice(1).join("\n");
    write("security.yaml", `catalogVersion: 1\ncatalogVersion: 2\n${withoutVersion}`);

    await expect(loadCatalogFiles(dir)).rejects.toThrow(/security\.yaml: invalid YAML/);
  });
});
