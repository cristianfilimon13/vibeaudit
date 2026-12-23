import { createHash } from "crypto";
import { severityOrder } from "@/lib/findings/grade";
import type { FindingSeverity } from "@/generated/prisma";
import { REDACTED, redactSecrets } from "./secret-redaction";

/** A type, not an interface, so that it fits the JSON column. */
export type RedactedPathMetadata = {
  pathRedacted: true;
  /** Absent when the path came masked: a digest of it would not identify the file. */
  pathDigest?: string;
};

/** Keep file identity for comparisons without retaining a sensitive path. */
export function redactedPathMetadata(path: string | null | undefined): RedactedPathMetadata | null {
  if (!path) return null;
  // The path of a stored report was masked before, so there is nothing left to hash.
  if (path.includes(REDACTED)) return { pathRedacted: true };
  if (!redactSecrets(path).changed) return null;
  return {
    pathRedacted: true,
    pathDigest: createHash("sha256").update("finding-path\0").update(path).digest("hex"),
  };
}

/**
 * Deterministic surrogate fingerprint for a Finding that carries no model-provided
 * fingerprint. Every Finding row must have a non-null fingerprint so the
 * live partial unique index `findings_live_fingerprint_key`
 * (auditResultId, source, fingerprint) WHERE deletedAt IS NULL actually dedupes
 * (Postgres treats each NULL as distinct, so nulls would never collapse).
 *
 * The formula MUST stay stable:
 *   sha256(auditResultId || source || coalesce(filePath, '') || title)
 * so a value computed here matches the one a re-run computes and the index
 * collapses true duplicates instead of stacking them.
 *
 * @param auditResultId  Owning AuditResult id (known only at the persist boundary).
 * @param source         FindingSource label as stored ("LLM" | "STATIC_ANALYZER" | …).
 * @param filePath       Finding file path, or null (coalesced to "").
 * @param title          Finding title AS STORED (post-redaction).
 */
export function surrogateFingerprint(
  auditResultId: string,
  source: string,
  filePath: string | null | undefined,
  title: string
): string {
  return createHash("sha256")
    .update(auditResultId + source + (filePath ?? "") + title)
    .digest("hex");
}

/**
 * The fingerprints of one batch of findings, in the order of `rows`. Two
 * findings with different IDs can have the same title and file, and both must
 * be stored (ADR-49). The first one keeps the surrogate, so existing rows still
 * match it. A later one also hashes its `findingRef`.
 *
 * A row with no ID, or whose second fingerprint is taken too, gets the taken one
 * back. The live unique index then refuses the write, and nothing is merged.
 *
 * @param rows   `filePath` is the original path, `title` the stored (redacted) one.
 * @param taken  Fingerprints of the live rows that the result already has.
 */
export function assignFindingFingerprints(
  auditResultId: string,
  source: string,
  rows: ReadonlyArray<{
    filePath: string | null | undefined;
    title: string;
    findingRef: string | null;
  }>,
  taken: ReadonlySet<string> = new Set()
): string[] {
  const used = new Set(taken);
  return rows.map(({ filePath, title, findingRef }) => {
    let fingerprint = surrogateFingerprint(auditResultId, source, filePath, title);
    if (used.has(fingerprint) && findingRef) {
      fingerprint = createHash("sha256")
        .update(auditResultId + source + (filePath ?? "") + title + findingRef)
        .digest("hex");
    }
    used.add(fingerprint);
    return fingerprint;
  });
}

/**
 * Even hidden duplicates are live in findings_live_fingerprint_key. A copy
 * has its own namespace and a stable identity independent of its wording.
 */
export function copyFingerprint(auditResultId: string, carriedFromFindingId: string): string {
  const identity = JSON.stringify([auditResultId, carriedFromFindingId]);
  return "copy:" + createHash("sha256").update(identity).digest("hex");
}

/**
 * Collapse a batch of about-to-be-inserted finding rows that share a surrogate
 * fingerprint, keeping the most severe per fingerprint. For the findings that
 * Checklist Mode writes. LLM findings are never merged here: they go through
 * `assignFindingFingerprints`.
 *
 * The surrogate is `sha256(auditResultId || source || filePath || title)` — it
 * deliberately excludes severity/lineNumber. Rows that differ ONLY by those
 * compute the same surrogate and would collide on the live partial unique
 * index `findings_live_fingerprint_key` — a single `createMany` INSERT would
 * throw P2002 and (via the per-domain retry/failure path) wipe the whole domain.
 * A surrogate collision is the intended dedupe here; collapsing to the
 * most severe row avoids the P2002 and never undercounts severity.
 *
 * @param rows Finding-create rows, each carrying its computed `fingerprint`.
 * @returns One row per distinct fingerprint, the most severe kept (input order
 *          preserved for the survivors; ties keep the first seen).
 */
export function dedupeFindingRowsBySurrogate<
  T extends { fingerprint: string; severity: FindingSeverity },
>(rows: T[]): T[] {
  const kept = new Map<string, T>();
  for (const row of rows) {
    const existing = kept.get(row.fingerprint);
    if (
      !existing ||
      severityOrder.indexOf(row.severity) < severityOrder.indexOf(existing.severity)
    ) {
      kept.set(row.fingerprint, row);
    }
  }
  return [...kept.values()];
}

