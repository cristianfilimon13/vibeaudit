import { createHash } from "node:crypto";

import type { AuditDomain } from "@/generated/prisma";

/**
 * Inputs needed to compute a cross-run lineage key. Deliberately excludes
 * `lineNumber` — code moves between iterations, so a stable identity must not
 * depend on it.
 */
export interface LineageKeyInput {
  domain: AuditDomain;
  filePath?: string | null;
  sourceMetadata?: unknown;
  title: string;
}

/**
 * Mirrors `normalizeTitle` from `crossDomainFingerprintRule`
 * (`src/lib/audit/refinement/rules/dedupe/cross-domain-fingerprint.ts`):
 * lowercase, collapse runs of non-alphanumerics to a single space, trim.
 */
export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Normalize a repo-relative path so the same file matches across runs even when
 * the auditor emits it with different leading markers or separators.
 */
export function normalizePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

/**
 * `sha256(domain | normPath(filePath) | normalizeTitle(title))`.
 * Architectural findings without a `filePath` key on `domain | normTitle` only.
 * Returns a 64-char hex digest (fits `FindingLineage.lineageKey @db.VarChar(64)`).
 */
export function computeLineageKey({ domain, filePath, title, sourceMetadata }: LineageKeyInput): string {
  if (!filePath && sourceMetadata && typeof sourceMetadata === "object" &&
      "pathRedacted" in sourceMetadata && sourceMetadata.pathRedacted === true &&
      "pathDigest" in sourceMetadata && typeof sourceMetadata.pathDigest === "string") {
    return createHash("sha256")
      .update(JSON.stringify(["redacted", domain, sourceMetadata.pathDigest, normalizeTitle(title)]))
      .digest("hex");
  }
  if (!filePath && sourceMetadata && typeof sourceMetadata === "object" &&
      "rawPathClaim" in sourceMetadata && typeof sourceMetadata.rawPathClaim === "string") {
    return createHash("sha256")
      .update(JSON.stringify(["claimed", domain, sourceMetadata.rawPathClaim, normalizeTitle(title)]))
      .digest("hex");
  }
  const normPath = filePath ? normalizePath(filePath) : "";
  const base = normPath
    ? `${domain}|${normPath}|${normalizeTitle(title)}`
    : `${domain}|${normalizeTitle(title)}`;
  return createHash("sha256").update(base).digest("hex");
}
