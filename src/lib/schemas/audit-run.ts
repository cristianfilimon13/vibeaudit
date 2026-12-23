import { z } from "zod";

import { BRANCH_SAFE_REGEX } from "@/lib/schemas/project";
import { engineChoiceFields, refineEngineChoice } from "@/lib/schemas/engine-choice";

export type { KeySource } from "@/lib/audit/backend";

// How a run was launched. Union-only (no DB enum): the value set is still
// churning and mixed-convention; promoting to a DB enum creates migration
// friction on every new trigger. Add new literals here.
export type TriggeredBy = "manual" | "auto_first_run" | "scheduled" | "webhook";

// Engine Zod enum derived from the single source of truth in engine-helpers.ts.
export { auditEngineEnum } from "@/lib/schemas/engine-choice";

// The branch of one run. Absent: the project's main branch.
export const runBranchSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(BRANCH_SAFE_REGEX, "Branch contains invalid characters")
  .optional();

export const auditRunTriggerSchema = z
  .object({
    triggeredBy: z.enum(["manual", "scheduled", "webhook"]).default("manual"),
    ...engineChoiceFields,
    branch: runBranchSchema,
    // Opt-IN comparative. When true AND the branch has a prior COMPLETED run,
    // the new run links `previousRunId` and gains a RECONCILING phase (track
    // resolved / still-present). Default false = standalone run.
    comparative: z.boolean().default(false),
  })
  .superRefine(refineEngineChoice);

export type AuditRunTriggerInput = z.infer<typeof auditRunTriggerSchema>;
