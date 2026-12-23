/**
 * Re-check verdict context, persisted under `Finding.sourceMetadata.recheck`.
 *
 * This lives in the `sourceMetadata` JSON column — NOT in dedicated columns and
 * NEVER overwriting the raw `description` / `suggestion` / `codeSnippet` (those
 * are redacted in place at the parse boundary). The merge helper
 * preserves any sibling keys the column already holds.
 *
 * Shape stored in sourceMetadata:
 *   {
 *     recheck: {
 *       verdict: "FIXED" | "STILL_PRESENT" | "PARTIALLY_FIXED",
 *       evidence: { file, line?, quote } | null,
 *       reasoning: string,       // the model's one-line rationale, or the cause of a failed check
 *       note: boolean,           // honest cross-file note applies (a non-FIXED verdict)
 *       at: string,              // ISO timestamp of the verdict
 *       trigger: "manual_recheck" | "reconcile",
 *       failed?: true            // the check gave no verdict; `verdict` is a default, not a result
 *     }
 *   }
 */

import type { Prisma } from "@/generated/prisma";
import type { RescanEvidence, RescanResult } from "@/lib/audit/rescan";

export interface RecheckMeta {
  verdict: RescanResult["verdict"];
  evidence: RescanEvidence | null;
  reasoning: string;
  note: boolean;
  at: string;
  trigger: "manual_recheck" | "reconcile";
  failed?: true;
}

const VALID_VERDICTS = new Set(["FIXED", "STILL_PRESENT", "PARTIALLY_FIXED"]);
const VALID_TRIGGERS = new Set(["manual_recheck", "reconcile"]);

function parseEvidence(raw: unknown): RescanEvidence | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const file = typeof e.file === "string" ? e.file : "";
  const quote = typeof e.quote === "string" ? e.quote : "";
  if (!file && !quote) return null;
  const line = typeof e.line === "number" ? e.line : undefined;
  return { file, quote, ...(line !== undefined ? { line } : {}) };
}

/**
 * Reads the `recheck` blob from a finding's `sourceMetadata`. Returns null for
 * null / non-object / absent / malformed values — always safe to call.
 */
export function readRecheckMeta(sourceMetadata: unknown): RecheckMeta | null {
  if (!sourceMetadata || typeof sourceMetadata !== "object") return null;
  const meta = sourceMetadata as Record<string, unknown>;
  const raw = meta.recheck;
  if (!raw || typeof raw !== "object") return null;

  const r = raw as Record<string, unknown>;
  if (!VALID_VERDICTS.has(r.verdict as string)) return null;
  if (typeof r.at !== "string") return null;

  return {
    verdict: r.verdict as RecheckMeta["verdict"],
    evidence: parseEvidence(r.evidence),
    // Blobs written by older versions have no reasoning field → "".
    reasoning: typeof r.reasoning === "string" ? r.reasoning : "",
    note: r.note === true,
    at: r.at,
    trigger: VALID_TRIGGERS.has(r.trigger as string)
      ? (r.trigger as RecheckMeta["trigger"])
      : "manual_recheck",
    ...(r.failed === true ? { failed: true as const } : {}),
  };
}

/**
 * Shallow-merges the `recheck` blob into an existing `sourceMetadata` object so
 * other keys (e.g. static-analyzer `evidence` / `raw`) survive. Returns a value
 * ready to write to the `Finding.sourceMetadata` JSON column.
 */
export function mergeRecheckMeta(
  existing: unknown,
  recheck: RecheckMeta
): Prisma.InputJsonValue {
  const base =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return { ...base, recheck } as unknown as Prisma.InputJsonValue;
}
