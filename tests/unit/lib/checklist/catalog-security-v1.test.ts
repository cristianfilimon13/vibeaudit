/**
 * The content of the frozen security catalog, version 1
 * (`prisma/checklist-catalog/security.yaml`). The schema itself is covered by
 * catalog-schema.test.ts; this test pins what the v1 security file must hold.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { DEFAULT_CATALOG_DIR, loadCatalogFiles } from "@/lib/checklist/catalog/load";
import { catalogFileSchema, type CatalogFile } from "@/lib/checklist/catalog/schema";

const CATALOG_PATH = path.resolve(process.cwd(), DEFAULT_CATALOG_DIR, "security.yaml");
const REQUIRED_STACKS = ["nextjs", "fastify", "python"] as const;

/** CWE-89, OWASP-2021-A03, ASVS-4.0.3-5.3.4 — the three standards v1 cites. */
const STANDARD_REF_PATTERN = /^(CWE-\d+|OWASP-2021-A(0[1-9]|10)|ASVS-4\.0\.3-\d{1,2}\.\d{1,2}\.\d{1,2})$/;

function loadSecurityCatalog(): CatalogFile {
  return catalogFileSchema.parse(parseYaml(readFileSync(CATALOG_PATH, "utf8")));
}

describe("security catalog v1 (prisma/checklist-catalog/security.yaml)", () => {
  const catalog = loadSecurityCatalog();

  it("passes catalogFileSchema as catalogVersion 1 of the SECURITY domain", () => {
    expect(catalog.catalogVersion).toBe(1);
    expect(catalog.domain).toBe("SECURITY");
  });

  it("is loaded by loadCatalogFiles from the default catalog directory", async () => {
    const files = await loadCatalogFiles(path.resolve(process.cwd(), DEFAULT_CATALOG_DIR));
    const security = files.find((file) => file.domain === "SECURITY");

    expect(security).toEqual(catalog);
  });

  it("holds 20 to 30 entries with unique SEC- ids", () => {
    const ids = catalog.entries.map((entry) => entry.catalogId);

    expect(ids.length).toBeGreaterThanOrEqual(20);
    expect(ids.length).toBeLessThanOrEqual(30);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^SEC-[A-Z]+-\d{3}$/);
    }
  });

  it("gives every entry at least one standard reference in a known format", () => {
    for (const entry of catalog.entries) {
      expect(entry.standardRefs.length, entry.catalogId).toBeGreaterThanOrEqual(1);
      for (const ref of entry.standardRefs) {
        expect(ref, `${entry.catalogId}: ${ref}`).toMatch(STANDARD_REF_PATTERN);
      }
    }
  });

  it("gives every bind hints for nextjs, fastify and python", () => {
    for (const entry of catalog.entries) {
      for (const bind of entry.bindingSpec.binds) {
        for (const stack of REQUIRED_STACKS) {
          expect(bind.hints[stack], `${entry.catalogId}.${bind.name}.${stack}`).toBeTruthy();
        }
      }
    }
  });

  it("gives every entry a non-empty question for the JUDGED fallback", () => {
    for (const entry of catalog.entries) {
      expect(entry.fallbackQuestion.length, entry.catalogId).toBeGreaterThan(0);
      expect(entry.fallbackQuestion.endsWith("?"), entry.catalogId).toBe(true);
    }
  });

  it("keeps every v1 entry active", () => {
    for (const entry of catalog.entries) {
      expect(entry.active ?? true, entry.catalogId).toBe(true);
    }
  });

  it("covers the required security areas", () => {
    const refs = new Set(catalog.entries.flatMap((entry) => entry.standardRefs));
    // One CWE per required area; each must be cited by some entry.
    const requiredCwes = {
      "authentication on routes": "CWE-306",
      "authorization on nested resources": "CWE-639",
      "input validation": "CWE-20",
      "SQL injection": "CWE-89",
      "NoSQL injection": "CWE-943",
      "command injection": "CWE-78",
      SSRF: "CWE-918",
      "XSS / unsafe HTML": "CWE-79",
      "hardcoded secrets": "CWE-798",
      "sensitive data in logs": "CWE-532",
      "cookies and session": "CWE-1004",
      "CSRF on mutations": "CWE-352",
      "open redirects": "CWE-601",
      "non-constant-time comparison": "CWE-208",
      "rate limiting on auth": "CWE-307",
      "security headers": "CWE-1021",
      uploads: "CWE-434",
      "errors leaking internals": "CWE-209",
    };

    const missing = Object.entries(requiredCwes)
      .filter(([, cwe]) => !refs.has(cwe))
      .map(([area]) => area);
    expect(missing).toEqual([]);
  });
});
