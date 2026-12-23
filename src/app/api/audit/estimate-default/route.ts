import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import {
  badRequest,
  getAuthSession,
  success,
  unauthorized,
  serverError,
} from "@/lib/api/helpers";
import { isOpenRouterEngine } from "@/lib/audit/engine-helpers";
import { resolveEngineSelection } from "@/lib/audit/launch-gate";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { engineChoiceFields, refineEngineChoice } from "@/lib/schemas/engine-choice";
import { computeModelEstimate } from "@/lib/usage/run-estimate";

// The engine Save & run would start the first audit on, as the new-project
// wizard sends it. OpenRouter needs a model from the curated list. `useByok`
// says the new project runs on the user's own Anthropic key: an Anthropic
// deployment then needs no instance key to start it.
const estimateQuerySchema = z
  .object({
    ...engineChoiceFields,
    useByok: z.enum(["true", "false"]).optional(),
  })
  .superRefine(refineEngineChoice);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { searchParams } = request.nextUrl;
    const parsed = estimateQuerySchema.safeParse({
      engine: searchParams.get("engine") ?? undefined,
      engineModel: searchParams.get("engineModel") ?? undefined,
      useByok: searchParams.get("useByok") ?? undefined,
    });
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    // The project does not exist yet. Only a super-admin picks the engine and
    // the model; anyone else gets the deployment's engine, and on OpenRouter
    // the default model, so the estimate prices what the first run would use.
    const useByok = parsed.data.useByok === "true";
    const selection = await resolveEngineSelection({ id: "", useByok }, session, {
      engine: parsed.data.engine,
      engineModel: parsed.data.engineModel,
    });
    if (selection instanceof NextResponse) return selection;
    const estimate = await computeModelEstimate({
      engine: selection.engine,
      model: isOpenRouterEngine(selection.engine)
        ? (selection.engineModel ?? defaultOpenRouterModelId())
        : undefined,
    });
    const usdEstimate = round2(estimate.usdEstimate);
    // Spread of ±50% gives the user a realistic P50–P90 band; keep two decimals
    // so the invariant `usdLow < usdEstimate < usdHigh` always holds (rounding
    // floors low and ceilings high to guarantee strict ordering for tiny estimates).
    const usdLow = Math.min(usdEstimate, Math.floor(estimate.usdLow * 100) / 100);
    const usdHigh = Math.max(
      usdEstimate + 0.01,
      Math.ceil(estimate.usdHigh * 100) / 100,
    );
    // null: a new project gets no 30-day cap (DEFAULT_PROJECT_CAP_USD unset).
    const defaultCapUsd = validateEnv().DEFAULT_PROJECT_CAP_USD ?? null;

    log.debug("[Audit] estimate-default fetched", { userId: session.user.id });
    return success({
      usdEstimate,
      usdLow,
      usdHigh,
      defaultCapUsd,
    });
  } catch (error) {
    return serverError(error, "GET /api/audit/estimate-default");
  }
}
