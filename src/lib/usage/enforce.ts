import { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { P90_TOKENS, estimateCost } from "@/lib/usage/pricing";
import { validateEnv } from "@/lib/env";
import { DEFAULT_CLAUDE_MODEL } from "@/lib/audit/models";
import { rescanCallCount } from "@/lib/audit/rescan-batches";

// === Spend-cap window invariant (single source of truth) ===
//
// The spend cap is enforced over **fixed 30-day cycles**. The first cycle starts
// at `Project.createdAt`, and every cycle lasts exactly 30 days. It is NOT a
// calendar month and NOT a sliding window: a project created on the 15th starts
// its second cycle 30 days later, never on the 1st of the month.
//
// `Project.monthlyUsdCap` keeps its legacy column name; it holds the 30-day cap.
// UI copy and docs say "30-day cap" for the limit and "30-day cycle" for the
// window. A `null` cap means the project has no cap.

/**
 * Fraction of the effective cap at which a managed run emits an observability
 * warning (it still proceeds). Single source of truth so the `assertWithinCap`
 * result flag and the run-trigger warn log can't drift apart.
 */
export const SPEND_WARNING_RATIO = 0.8;
const CYCLE_LENGTH_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * Start of the current spend-cap cycle: the most recent 30-day cycle boundary
 * measured from `projectCreatedAt` (the anchor). Returns the project creation
 * instant during the first 30 days, then advances by whole 30-day cycles.
 * Anchored to `project.createdAt` — never `user.createdAt` and never the 1st of
 * the calendar month. See the window invariant above.
 */
export function getCurrentCycleStart(projectCreatedAt: Date): Date {
  const now = Date.now();
  const created = projectCreatedAt.getTime();
  const elapsed = Math.max(0, now - created);
  const cyclesElapsed = Math.floor(elapsed / CYCLE_LENGTH_MS);
  return new Date(created + cyclesElapsed * CYCLE_LENGTH_MS);
}

export function getCurrentCycleEnd(projectCreatedAt: Date): Date {
  const start = getCurrentCycleStart(projectCreatedAt);
  return new Date(start.getTime() + CYCLE_LENGTH_MS);
}

export function computeEffectiveCap(project: {
  monthlyUsdCap: Prisma.Decimal | null;
  capOverrideUsd: Prisma.Decimal | null;
  capOverrideExpiresAt: Date | null;
}): Prisma.Decimal | null {
  if (project.monthlyUsdCap === null) return null;
  const base = new Prisma.Decimal(project.monthlyUsdCap);
  if (
    project.capOverrideUsd !== null &&
    project.capOverrideExpiresAt !== null &&
    project.capOverrideExpiresAt.getTime() > Date.now()
  ) {
    return base.plus(project.capOverrideUsd);
  }
  return base;
}

export type EstimateJobKind =
  | "AUDIT_FULL"
  | "AUDIT_SINGLE"
  | "PROMPT_GEN_BULK"
  | "PROMPT_GEN_ONE";

// Number of audit prompt domains seeded per project. Single source of truth
// for cost-estimation callers (auto-start, manual runs, project page).
// Must equal the number of active prompts installed by `prisma/seed.ts` (16 `domain:`
// entries) — locked by tests/unit/usage/domain-count-invariant.test.ts so a seed change
// surfaces in CI instead of silently under-counting estimates.
//
// Cap sanity check (revisit if pricing changes): a 16-domain AUDIT_FULL on the default
// Sonnet estimate model costs 16×(60k in×$3/M + 6k out×$15/M) = $4.32, plus the reviewer
// overhead (AUDIT_REFINEMENT_REVIEWER_BUDGET_USD default $0.50) = $4.82. A new project has
// no cap by default; the $10 example cap in .env.example and SELF-HOSTING.md still fits a
// first full run, so an operator who copies it can auto-start the first audit.
export const DEFAULT_AUDIT_DOMAIN_COUNT = 16;

export function estimateJobCost(
  kind: EstimateJobKind,
  opts?: { domainCount?: number; model?: string }
): Prisma.Decimal {
  const model = opts?.model ?? DEFAULT_CLAUDE_MODEL;
  const domainCount = opts?.domainCount ?? DEFAULT_AUDIT_DOMAIN_COUNT;

  switch (kind) {
    case "AUDIT_FULL":
      return estimateCost(
        model,
        P90_TOKENS.AUDIT_PER_DOMAIN.input * domainCount,
        P90_TOKENS.AUDIT_PER_DOMAIN.output * domainCount
      );
    case "AUDIT_SINGLE":
      return estimateCost(
        model,
        P90_TOKENS.AUDIT_PER_DOMAIN.input,
        P90_TOKENS.AUDIT_PER_DOMAIN.output
      );
    case "PROMPT_GEN_BULK":
      return estimateCost(
        model,
        P90_TOKENS.PROMPT_GENERATION.input * domainCount,
        P90_TOKENS.PROMPT_GENERATION.output * domainCount
      );
    case "PROMPT_GEN_ONE":
      return estimateCost(
        model,
        P90_TOKENS.PROMPT_GENERATION.input,
        P90_TOKENS.PROMPT_GENERATION.output
      );
  }
}

export function estimateDomainMatchOverhead(): Prisma.Decimal {
  const env = validateEnv();
  return new Prisma.Decimal(
    env.AUDIT_DOMAIN_MATCH_ENABLED ? String(env.AUDIT_RECONCILE_MATCH_BUDGET_USD) : "0"
  );
}

export function estimateRunOverheadCost(opts: {
  comparative: boolean;
  prevOpenFindingCount?: number;
  model?: string;
}): Prisma.Decimal {
  const model = opts.model ?? DEFAULT_CLAUDE_MODEL;
  const env = validateEnv();
  // Construct Decimals from the string form of the (float) env values so a
  // configured value like 0.1 / 0.3 doesn't carry float drift into the cap math.
  let total = new Prisma.Decimal(String(env.AUDIT_REFINEMENT_REVIEWER_BUDGET_USD));

  if (!opts.comparative) {
    return total;
  }

  total = total.plus(new Prisma.Decimal(String(env.AUDIT_RECONCILE_MATCH_BUDGET_USD)));

  const prevOpenFindingCount = opts.prevOpenFindingCount ?? 0;
  if (prevOpenFindingCount <= 0) {
    return total;
  }

  const batchCount = rescanCallCount(prevOpenFindingCount);
  const batchCost = estimateCost(
    model,
    P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.input,
    P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.output
  );
  return total.plus(batchCost.times(batchCount));
}

/**
 * Pre-flight cost of a manual re-check: one rescan batch per ten findings, each
 * at the per-batch estimate of the model.
 */
export function estimateRecheckCost(opts: {
  findingCount: number;
  model?: string;
}): Prisma.Decimal {
  const model = opts.model ?? DEFAULT_CLAUDE_MODEL;
  const batchCount = rescanCallCount(opts.findingCount);
  const batchCost = estimateCost(
    model,
    P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.input,
    P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.output
  );
  return batchCost.times(batchCount);
}

export type AssertWithinCapResult =
  | {
      ok: true;
      currentSpend: Prisma.Decimal;
      effectiveCap: Prisma.Decimal | null;
      // Set when a capped run is within budget but spend has reached
      // SPEND_WARNING_RATIO of the cap — callers emit an observability warn.
      atWarningThreshold?: boolean;
    }
  | {
      ok: false;
      currentSpend: Prisma.Decimal;
      effectiveCap: Prisma.Decimal;
      projected: Prisma.Decimal;
      reason: "CAP_EXCEEDED";
      cycleEnd: Date;
    };

export async function assertWithinCap(params: {
  projectId: string;
  estimatedCost: Prisma.Decimal;
}): Promise<AssertWithinCapResult> {
  const project = await prisma.project.findUnique({
    where: { id: params.projectId },
    select: {
      createdAt: true,
      monthlyUsdCap: true,
      capOverrideUsd: true,
      capOverrideExpiresAt: true,
    },
  });
  if (!project) {
    return {
      ok: true,
      currentSpend: new Prisma.Decimal(0),
      effectiveCap: null,
    };
  }

  const effectiveCap = computeEffectiveCap(project);
  const cycleStart = getCurrentCycleStart(project.createdAt);
  const aggregate = await prisma.apiUsage.aggregate({
    where: { projectId: params.projectId, createdAt: { gte: cycleStart } },
    _sum: { costUsd: true },
  });
  const currentSpend = aggregate._sum.costUsd ?? new Prisma.Decimal(0);

  if (effectiveCap === null) {
    return { ok: true, currentSpend, effectiveCap: null };
  }

  const projected = currentSpend.plus(params.estimatedCost);
  if (projected.greaterThan(effectiveCap)) {
    return {
      ok: false,
      currentSpend,
      effectiveCap,
      projected,
      reason: "CAP_EXCEEDED",
      cycleEnd: getCurrentCycleEnd(project.createdAt),
    };
  }
  const atWarningThreshold = currentSpend.greaterThanOrEqualTo(
    effectiveCap.times(SPEND_WARNING_RATIO)
  );
  return { ok: true, currentSpend, effectiveCap, atWarningThreshold };
}
