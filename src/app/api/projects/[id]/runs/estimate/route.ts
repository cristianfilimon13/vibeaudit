import { NextResponse, type NextRequest } from "next/server";

import type { Prisma } from "@/generated/prisma";
import {
  badRequest,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { isCliEngine, isOpenRouterEngine } from "@/lib/audit/engine-helpers";
import { resolveEngineSelection, type LaunchSelection } from "@/lib/audit/launch-gate";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { computeOpenRouterCost } from "@/lib/audit/openrouter-pricing";
import { countMissingPromptDomains } from "@/lib/audit/prompt-generator";
import { findComparativeBaseline } from "@/lib/audit/run-baseline";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { runBranchSchema } from "@/lib/schemas/audit-run";
import { estimateJobCost } from "@/lib/usage/enforce";
import { P90_TOKENS } from "@/lib/usage/pricing";
import { computeRunEstimate } from "@/lib/usage/run-estimate";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * The cost of generating the missing project prompts, on the engine and the
 * model the run would use: the OpenRouter price of the model on openrouter (the
 * client's default model when none is picked), the Anthropic table elsewhere.
 */
async function promptGenBulkCost(
  selection: LaunchSelection,
  missingDomainCount: number
): Promise<Prisma.Decimal> {
  if (isOpenRouterEngine(selection.engine)) {
    const perDomain = await computeOpenRouterCost(
      selection.engineModel ?? defaultOpenRouterModelId(),
      P90_TOKENS.PROMPT_GENERATION.input,
      P90_TOKENS.PROMPT_GENERATION.output
    );
    return perDomain.times(missingDomainCount);
  }
  return estimateJobCost("PROMPT_GEN_BULK", { domainCount: missingDomainCount });
}

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;
    const requestedEngine = request.nextUrl.searchParams.get("engine");
    const requestedModel = request.nextUrl.searchParams.get("model");
    log.apiCall("ProjectRunEstimate", "GET", {
      userId: session.user.id,
      projectId,
      requestedEngine,
      requestedModel,
    });

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true, repoType: true, repoPath: true, branch: true, useByok: true },
    });
    if (!project) return notFound("Project");

    // Comparative is opt-in: the passive/default estimate must not
    // include reconcile overhead. Only look up the baseline when the caller asks
    // for a comparative estimate via `?comparative=true`.
    const wantsComparative =
      request.nextUrl.searchParams.get("comparative") === "true";
    // The branch of the run being estimated, for its baseline. The launch checks
    // that the branch exists; the estimate only looks up runs.
    const branch = runBranchSchema.safeParse(
      request.nextUrl.searchParams.get("branch") ?? undefined
    );
    if (!branch.success) return badRequest("Invalid branch");
    const baseline = wantsComparative
      ? await findComparativeBaseline(project, branch.data ?? project.branch)
      : null;
    const comparative = baseline !== null;
    const prevOpenFindingCount = baseline
      ? await prisma.finding.count({
          where: {
            status: { in: ["OPEN", "RESOLVED"] },
            visibleInReport: true,
            deletedAt: null, // Exclude soft-deleted from carry-forward count
            auditResult: { auditRunId: baseline.id },
          },
        })
      : 0;

    // The engine and the model the launch would resolve: a request picks them
    // only for a super-admin.
    const selection = await resolveEngineSelection(project, session, {
      engine: requestedEngine,
      engineModel: requestedModel,
    });
    if (selection instanceof NextResponse) return selection;
    const { engine } = selection;

    const estimate = await computeRunEstimate(projectId, {
      engine,
      model: selection.engineModel ?? undefined,
      comparative,
      prevOpenFindingCount,
    });

    // Signal the one-time prompt-regen cost this run would trigger (an active
    // domain with no project prompt config falls back to the raw meta-template
    // until regenerated). Sized on what's actually missing, not the full
    // active set. Omitted entirely once the project's coverage is complete.
    const missingPromptDomainCount = await countMissingPromptDomains(projectId);
    const promptGenBulk =
      missingPromptDomainCount > 0
        ? {
            missingDomainCount: missingPromptDomainCount,
            // CLI engines never consume managed credit for prompt-gen either
            // — same rule as the top-level $ fields below.
            usdEstimate: isCliEngine(engine)
              ? null
              : Number(
                  (await promptGenBulkCost(selection, missingPromptDomainCount)).toFixed(4)
                ),
          }
        : null;

    if (isCliEngine(engine)) {
      return success({
        ...estimate,
        usdLow: null,
        usdHigh: null,
        usdEstimate: null,
        ...(promptGenBulk ? { promptGenBulk } : {}),
      });
    }

    return success({
      ...estimate,
      ...(promptGenBulk ? { promptGenBulk } : {}),
    });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/runs/estimate");
  }
}
