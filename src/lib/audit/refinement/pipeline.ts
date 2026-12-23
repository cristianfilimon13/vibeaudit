import { AuditCanceledError, rethrowIfCanceled } from "@/lib/audit/cancellation";
import { log } from "@/lib/logger";

import { ALL_RULES, RULE_PHASE_ORDER } from "./rules/registry";
import type {
  QualityRule,
  RuleContext,
  RuleOutcome,
  RulePhase,
} from "./rules/types";

export interface PipelineResult {
  context: RuleContext;
  outcomes: RuleOutcome[];
}

export async function runPipeline(
  rules: QualityRule[] = ALL_RULES,
  ctx: RuleContext
): Promise<PipelineResult> {
  const grouped = groupRulesByPhase(rules);
  const outcomes: RuleOutcome[] = [];

  for (const phase of RULE_PHASE_ORDER) {
    const phaseRules = grouped[phase];
    log.info("[RefinementPipeline] phase started", {
      auditRunId: ctx.auditRunId,
      phase,
      ruleCount: phaseRules.length,
    });

    const phaseStart = outcomes.length;
    let findingsTouched = 0;
    for (const rule of phaseRules) {
      // A canceled run gets no further rules: their writes would be refused anyway.
      if (ctx.signal?.aborted) throw new AuditCanceledError();
      try {
        const outcome = await rule.run(ctx);
        outcomes.push(outcome);
        findingsTouched += outcome.findingsTouched;
      } catch (error) {
        // A cancel is not a rule failure: it stops the pipeline.
        rethrowIfCanceled(error, ctx.signal);
        // Per-rule soft-fail: a flaky filesystem / transient error in one
        // deterministic rule must not blow up the whole refinement run.
        // Downgrade to PARTIAL_FAILED and continue with remaining rules.
        const message = error instanceof Error ? error.message : String(error);
        log.warn("[RefinementPipeline] rule failed", {
          ruleId: rule.id,
          phase,
          error: message,
        });
        outcomes.push({
          ruleId: rule.id,
          phase,
          findingsTouched: 0,
          diagnostics: [message],
        });
        ctx.telemetry.status = "PARTIAL_FAILED";
      }
    }

    log.info("[RefinementPipeline] phase completed", {
      auditRunId: ctx.auditRunId,
      phase,
      ruleCount: phaseRules.length,
      outcomeCount: outcomes.length - phaseStart,
      findingsTouched,
    });
  }

  return {
    context: ctx,
    outcomes,
  };
}

function groupRulesByPhase(
  rules: QualityRule[]
): Record<RulePhase, QualityRule[]> {
  return RULE_PHASE_ORDER.reduce<Record<RulePhase, QualityRule[]>>(
    (acc, phase) => {
      acc[phase] = rules.filter((rule) => rule.phase === phase);
      return acc;
    },
    {
      format: [],
      evidence: [],
      reviewer: [],
      dedupe: [],
      visibility: [],
      scoring: [],
    }
  );
}
