/**
 * The content hash of one checklist item.
 *
 * `sha256(ruleYaml | question | severity | class)`. It enters the judged-answer
 * cache key and the run's `rulesetHash`, so any change to what the
 * item checks, or how strongly, gives a new hash. The four fields are hashed
 * as a JSON array: a `|` inside a rule can never shift a field boundary, and
 * `null` stays distinct from an empty string.
 */
import { createHash } from "node:crypto";

import type { CheckClass, FindingSeverity } from "@/generated/prisma";

export function computeItemContentHash(input: {
  ruleYaml: string | null;
  question: string | null;
  severity: FindingSeverity;
  class: CheckClass;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([input.ruleYaml, input.question, input.severity, input.class]))
    .digest("hex");
}
