import { z } from "zod";

import { AUDIT_ENGINES } from "@/lib/audit/engine-helpers";
import { isValidOpenRouterModel } from "@/lib/audit/openrouter-models";

// The engine a caller asks for, on every route that starts a run (the run
// trigger and the auto-start of POST /api/projects). A leaf module: the run and
// project schemas both import it, and audit-run.ts already imports project.ts.

export const auditEngineEnum = z.enum(AUDIT_ENGINES);

export const engineChoiceFields = {
  engine: auditEngineEnum.optional(),
  engineModel: z.string().trim().min(1).optional(),
};

/** OpenRouter needs a model, and only a model from the curated list. */
export function refineEngineChoice(
  value: { engine?: string; engineModel?: string },
  ctx: z.RefinementCtx
): void {
  if (value.engine !== "openrouter") return;

  if (!value.engineModel) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["engineModel"],
      message: "OpenRouter requires an engineModel.",
    });
    return;
  }

  if (!isValidOpenRouterModel(value.engineModel)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["engineModel"],
      message: "Unknown OpenRouter model.",
    });
  }
}
