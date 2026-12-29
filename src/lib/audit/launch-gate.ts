import { NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma";
import { badRequest, forbidden, paymentRequired } from "@/lib/api/helpers";
import {
  resolveAuditBackend,
  type AuditEngine,
  type KeySource,
} from "@/lib/audit/backend";
import {
  isAnthropicKeyEngine,
  isOpenRouterEngine,
  isPlatformBilledEngine,
} from "@/lib/audit/engine-helpers";
import { checkByokKeyPreflight } from "@/lib/audit/anthropic-key";
import { resolveRunModel } from "./cli-settings";
import { isValidOpenRouterModel } from "@/lib/audit/openrouter-models";
import {
  checkProjectGithubAccess,
  githubAccessErrorResponse,
} from "@/lib/github/repo-access";
import { assertWithinCap, type AssertWithinCapResult } from "@/lib/usage/enforce";

export interface LaunchGateResult {
  engine: AuditEngine;
  keySource: KeySource;
}

export interface LaunchGateOptions {
  /**
   * Engine the caller wants. Callers are responsible for the super-admin gating
   * (some routes `forbidden()`, others silently ignore a non-admin request), so
   * this is expected to already be the allowed preference. Falls back to the
   * deployment's configured backend when omitted.
   */
  requestedEngine?: string | null;
  /**
   * When provided, the 30-day cap of the platform key is enforced against this estimate.
   * CLI engines and BYOK never consume managed credit, so they are never capped.
   */
  estimatedCost?: Prisma.Decimal;
  /** Message returned when a BYOK project has no stored Anthropic key. */
  byokMissingKeyMessage?: string;
}

const DEFAULT_BYOK_MISSING_KEY_MESSAGE =
  "Add your Anthropic API key before running this BYOK project";

const INVALID_OPENROUTER_MODEL_MESSAGE = "OpenRouter requires a valid curated model.";

/** The engine a launch runs on, its model, and the key that pays. */
export interface LaunchSelection {
  engine: AuditEngine;
  /**
   * A CLI model snapshot or a curated OpenRouter selection. Anthropic API
   * engines and the implicit OpenRouter default have no per-run override.
   */
  engineModel: string | null;
  keySource: KeySource;
}

export interface LaunchSelectionGateOptions {
  /**
   * When provided, the 30-day cap of the platform key is enforced against this estimate.
   * CLI engines and BYOK never consume managed credit, so they are never capped.
   */
  estimatedCost?: Prisma.Decimal;
  /** Message returned when a BYOK project has no stored Anthropic key. */
  byokMissingKeyMessage?: string;
}

/**
 * The 402 for a request on the platform key whose estimate takes the project
 * over its 30-day cap. Every route that checks the cap before paid work answers
 * with this body, so the client reads one shape.
 */
export function capExceededResponse(
  capCheck: Extract<AssertWithinCapResult, { ok: false }>,
  estimatedCost: Prisma.Decimal
): NextResponse {
  return paymentRequired("CAP_EXCEEDED", {
    currentSpend: Number(capCheck.currentSpend.toFixed(4)),
    effectiveCap: Number(capCheck.effectiveCap.toFixed(2)),
    projectedCost: Number(estimatedCost.toFixed(4)),
    projected: Number(capCheck.projected.toFixed(4)),
    cycleEnd: capCheck.cycleEnd.toISOString(),
  });
}

/**
 * Resolves the engine (the requested one, else the deployment's configured
 * backend) and derives who pays. A configuration that cannot run the engine
 * answers 400 with the reason.
 */
async function resolveEngine(
  project: { useByok: boolean },
  requestedEngine: string | null | undefined
): Promise<LaunchGateResult | NextResponse> {
  let engine: AuditEngine;
  try {
    ({ engine } = await resolveAuditBackend(requestedEngine, {
      allowMissingApiKey: project.useByok === true,
    }));
  } catch (error) {
    return badRequest(error instanceof Error ? error.message : String(error));
  }

  const keySource: KeySource =
    isAnthropicKeyEngine(engine) && project.useByok ? "byok" : "managed";
  return { engine, keySource };
}

/**
 * Resolves what a launch runs on, from the engine and the model the request
 * names. Only a super-admin picks them: for anyone else both are dropped, so the
 * run takes the deployment's engine and, on OpenRouter, the client's default
 * model. An OpenRouter launch accepts only a curated model; an explicit
 * OpenRouter request must name one. A refusal is a 400 `NextResponse` the caller
 * returns as-is.
 *
 * This resolves only. The BYOK pre-flight and the cap are `gateLaunchSelection`,
 * so a route can price the resolved engine and model before it checks the cap.
 */
export async function resolveEngineSelection(
  project: { id: string; useByok: boolean },
  session: { user: { id: string; isSuperAdmin?: boolean } },
  input: { engine?: string | null; engineModel?: string | null }
): Promise<LaunchSelection | NextResponse> {
  const canPick = session.user.isSuperAdmin === true;
  const requestedEngine = canPick ? (input.engine ?? null) : null;
  const requestedModel = canPick ? input.engineModel || null : null;

  if (requestedEngine === "openrouter" && requestedModel === null) {
    return badRequest(INVALID_OPENROUTER_MODEL_MESSAGE);
  }

  const resolved = await resolveEngine(project, requestedEngine ?? undefined);
  if (resolved instanceof NextResponse) return resolved;

  // Only OpenRouter runs a model the request picks.
  if (!isOpenRouterEngine(resolved.engine)) {
    return { ...resolved, engineModel: await resolveRunModel(resolved.engine) };
  }
  if (requestedModel !== null && !isValidOpenRouterModel(requestedModel)) {
    return badRequest(INVALID_OPENROUTER_MODEL_MESSAGE);
  }
  return { ...resolved, engineModel: requestedModel };
}

/**
 * Checks that a resolved selection may launch: a BYOK project needs a stored
 * Anthropic key that is not marked invalid, and a launch on the platform key
 * must fit the project's 30-day cap when an estimate is given. Returns null
 * when the launch may go on, or a `NextResponse` refusal (400 / 402 / 403) the
 * caller returns as-is. The GitHub access check is not part of it.
 */
export async function gateLaunchSelection(
  project: { id: string; useByok: boolean },
  session: { user: { id: string } },
  selection: LaunchSelection,
  opts?: LaunchSelectionGateOptions
): Promise<NextResponse | null> {
  const { engine, keySource } = selection;

  if (isAnthropicKeyEngine(engine) && keySource === "byok") {
    // Pre-flight on both presence AND stored status: a key
    // marked "invalid" (e.g. a prior run's 401/403 flipped it) is rejected here
    // with a 403, not deferred to the first LLM call. Presence-only gating
    // (hasAnthropicApiKey) is insufficient on a run-trigger path.
    const keyCheck = await checkByokKeyPreflight(session.user.id);
    if (!keyCheck.ok) {
      if (keyCheck.reason === "invalid") {
        return forbidden(
          "Your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations."
        );
      }
      return badRequest(
        opts?.byokMissingKeyMessage ?? DEFAULT_BYOK_MISSING_KEY_MESSAGE
      );
    }
  }

  if (
    isPlatformBilledEngine(engine) &&
    keySource === "managed" &&
    opts?.estimatedCost !== undefined
  ) {
    const estimatedCost = opts.estimatedCost;
    const capCheck = await assertWithinCap({ projectId: project.id, estimatedCost });
    if (!capCheck.ok) return capExceededResponse(capCheck, estimatedCost);
  }

  return null;
}

/**
 * Canonical launch-time gate. Resolves the engine, derives
 * the key source, enforces BYOK key presence, and (optionally) the managed-key
 * cap. There are no plans: any BYOK project may launch once its key passes the
 * pre-flight. Last, a GitHub App project must pass the GitHub access check: the
 * user still sees the repository on GitHub, and so does the installation. The
 * local rules run first, so a launch they refuse costs no GitHub request.
 * Returns the resolved gate on success, or a `NextResponse` error (400 / 402 /
 * 403, or the access check's 409 / 503) the caller should return as-is. An
 * error of the access check that is not a GitHub refusal (a database error)
 * reaches the caller as an error.
 *
 * The caller filters the requested engine itself and names no model, so an
 * OpenRouter launch here runs the client's default model. A launch that takes
 * the engine and the model from the request uses `resolveEngineSelection` and
 * `gateLaunchSelection` instead.
 */
export async function resolveLaunchGate(
  project: { id: string; useByok: boolean },
  session: { user: { id: string } },
  opts?: LaunchGateOptions
): Promise<LaunchGateResult | NextResponse> {
  const resolved = await resolveEngine(project, opts?.requestedEngine);
  if (resolved instanceof NextResponse) return resolved;

  const refusal = await gateLaunchSelection(
    project,
    session,
    { ...resolved, engineModel: null },
    {
      estimatedCost: opts?.estimatedCost,
      byokMissingKeyMessage: opts?.byokMissingKeyMessage,
    }
  );
  if (refusal) return refusal;

  const access = await checkProjectGithubAccess(project.id);
  if (!access.ok) return githubAccessErrorResponse(access.failure);

  return resolved;
}
