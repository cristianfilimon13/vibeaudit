/**
 * The fingerprint of a mirrored checklist finding.
 *
 * `sha256("checklist" | checkKey | elementKey)`. Deterministic across runs, so
 * the comparative reconcile pairs a failed element with
 * itself on the next run without looking at titles or line numbers.
 */
import { createHash } from "node:crypto";

export function checklistFingerprint(checkKey: string, elementKey: string): string {
  return createHash("sha256")
    .update("checklist" + "|" + checkKey + "|" + elementKey)
    .digest("hex");
}
