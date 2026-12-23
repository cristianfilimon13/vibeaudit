/**
 * The shape of one catalog file in `prisma/checklist-catalog/`.
 *
 * A file holds the entries of ONE domain under ONE catalog version:
 *   { catalogVersion, domain, entries: CatalogEntryInput[] }
 * `seedCatalog` (./load.ts) writes each entry as a `CheckCatalogEntry` row keyed
 * by (catalogId, catalogVersion). Later code binds to these names.
 *
 * Objects are strict: an unknown key (a typo such as `severty`) fails the file
 * instead of silently dropping a field of a frozen catalog.
 */
import { z } from "zod";

import { AuditDomain, FindingSeverity } from "@/generated/prisma";

/** "SEC-AUTHZ-001": upper-case segments joined by "-", fits `VarChar(64)`. */
const CATALOG_ID_PATTERN = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;

const text = z.string().trim().min(1);

const bindSchema = z.strictObject({
  /** The name the compiler uses for this set of elements, e.g. "apiRoutes". */
  name: text,
  kind: z.enum(["glob", "symbol"]),
  // Per-stack hint, keyed by stack: { nextjs: "app/**/route.ts", fastify: "…", python: "…" }.
  hints: z
    .record(text, text)
    .refine((hints) => Object.keys(hints).length > 0, {
      message: "hints needs at least one stack",
    }),
});

const bindingSpecSchema = z
  .strictObject({
    binds: z.array(bindSchema).min(1),
    languages: z.array(text).min(1),
  })
  .superRefine((spec, ctx) => {
    const seen = new Set<string>();
    spec.binds.forEach((bind, index) => {
      if (seen.has(bind.name)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate bind name "${bind.name}"`,
          path: ["binds", index, "name"],
        });
      }
      seen.add(bind.name);
    });
  });

export const catalogEntrySchema = z.strictObject({
  catalogId: z
    .string()
    .trim()
    .max(64)
    .regex(CATALOG_ID_PATTERN, 'catalogId must look like "SEC-AUTHZ-001"'),
  intent: text,
  /** The general requirement, never a project value. */
  criterion: text,
  severity: z.enum(FindingSeverity),
  /** At least one external standard, e.g. "CWE-862", "ASVS-4.0.3-4.1.1". */
  standardRefs: z.array(text).min(1),
  bindingSpec: bindingSpecSchema,
  /** The narrow question asked when the check drops to JUDGED. */
  fallbackQuestion: text,
  /** Literals a compiled pattern may contain (the "value vs criterion" lint). */
  allowedLiterals: z.array(text),
  active: z.boolean().optional(),
});

export const catalogFileSchema = z
  .strictObject({
    catalogVersion: z.number().int().positive(),
    domain: z.enum(AuditDomain),
    entries: z.array(catalogEntrySchema).min(1),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.entries.forEach((entry, index) => {
      if (seen.has(entry.catalogId)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate catalogId "${entry.catalogId}"`,
          path: ["entries", index, "catalogId"],
        });
      }
      seen.add(entry.catalogId);
    });
  });

export type CatalogEntryInput = z.infer<typeof catalogEntrySchema>;
export type CatalogFile = z.infer<typeof catalogFileSchema>;
