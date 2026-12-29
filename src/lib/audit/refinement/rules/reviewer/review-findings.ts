import { createHash } from "node:crypto";

import { Prisma } from "@/generated/prisma";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { getQualityModel } from "@/lib/audit/models";
import { isCliEngine } from "@/lib/audit/engine-helpers";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { estimateCost } from "@/lib/usage/pricing";
import { CallCap, ReviewerBudget } from "../../reviewer/budget";
import {
  getReviewerCacheKey,
  readReviewerCacheBatch,
  acquireReviewerLocks,
  releaseReviewerLocks,
  writeReviewerCache,
} from "../../reviewer/cache";
import {
  isCitationInSnippet,
  reviewFindingsBatch,
  validateReviewerDecision,
  type ReviewerBatchResult,
} from "../../reviewer/client";
import { selectFindingsForReviewer } from "../../reviewer/selector";
import type { QualityRule, RefinedFindingState } from "../types";
import { truncateForReviewer } from "./snippet";

const REVIEWER_BATCH_SIZE = 10;

export const reviewFindingsRule: QualityRule = {
  id: "reviewer.review_findings",
  version: "1.1.0",
  phase: "reviewer",
  async run(ctx) {
    // Before every early stop: the check needs no reviewer call.
    const touched = new Set<string>();
    if (!ctx.scopeAuditResultId) recheckStoredDecisions(ctx.findings, touched);

    // BYOK key unavailable (resolution failed upstream → keySource "byok" with no
    // apiKey). We cannot run quality review on the user's key and must NOT burn
    // managed credit, so skip the reviewer entirely and downgrade to
    // PARTIAL_FAILED; raw findings are served unrefined.
    if (ctx.keySource === "byok" && !ctx.apiKey) {
      restoreStoredVerifications(ctx.findings, touched);
      ctx.telemetry.status = "PARTIAL_FAILED";
      log.warn(
        "[RefinementReviewer] BYOK key unavailable; skipping reviewer (PARTIAL_FAILED, no platform credit spent)",
        { auditRunId: ctx.auditRunId },
      );
      return {
        ruleId: "reviewer.review_findings",
        phase: "reviewer",
        findingsTouched: touched.size,
        metadata: { skipped: "byok_key_unavailable" },
      };
    }

    const diagnostics: string[] = [];
    let nearLimitWarned = false;
    const env = validateEnv();
    const budget = new ReviewerBudget(
      env.AUDIT_REFINEMENT_REVIEWER_BUDGET_USD,
      Number(ctx.telemetry.reviewerCostUsd),
    );
    // The budget caps PLATFORM spend only. CLI ($0) and BYOK-API (user's key,
    // recorded as $0 platform spend) cost the platform nothing — same predicate
    // as the recordUsage override (viaCli || keySource==="byok") and rescan.ts —
    // so they must not be gated by the managed cap.
    const useLocalCli = isCliEngine(ctx.engine);
    const managedSpend = !useLocalCli && ctx.keySource !== "byok";
    // The call cap bounds every engine, CLI and BYOK included: one cap for the
    // whole refinement run.
    const maxCalls = env.AUDIT_REFINEMENT_REVIEWER_MAX_CALLS;
    const callCap = new CallCap(maxCalls);
    // A single-domain audit reviews the new findings only. Only a whole-run
    // rerun can replace a decision already stored for an older finding.
    const candidates = selectFindingsForReviewer(
      ctx.scopeAuditResultId
        ? ctx.findings.filter((finding) => finding.reviewerVerdict === null)
        : ctx.findings
    );
    // Track actual (post-call) reviewer cost so AuditRefinementRun.reviewerCostUsd
    // reconciles with the per-call api_usage records (instead of being a sum of
    // pre-flight estimates that drift from reality).
    let actualReviewerCost = new Prisma.Decimal(ctx.telemetry.reviewerCostUsd);
    type ReviewEntry = {
      finding: (typeof candidates)[number];
      snippet: string;
      sourceLength: number;
      cacheKey: string;
    };
    const qualityModel = getQualityModel();
    // A CLI alias can resolve to a versioned name in the response. Cache by
    // the requested engine and snapshot, keeping telemetry on the actual name.
    const cliCacheModel = useLocalCli ? `${ctx.engine}:${ctx.model ?? "default"}` : undefined;

    // Compute every candidate's cache key, then read them all in ONE Redis
    // MGET (was N serial GETs). Misses are partitioned by a single-flight lock so a
    // concurrent refinement run reviewing the same fingerprint doesn't double-call
    // the LLM — the lock winner reviews; the loser defers and re-reads the cache.
    const keyed: ReviewEntry[] = candidates.map((finding) => {
      const { snippet, sourceLength } = getReviewerSnippet(finding);
      // A literal final line and our appended notice can render identically
      // while supporting different citations. Separate their cache entries.
      const hash = createHash("sha256").update(snippet);
      if (sourceLength < snippet.length) hash.update(`:${sourceLength}`);
      const cacheKey = getReviewerCacheKey({
        projectId: ctx.projectId,
        findingFingerprint: finding.fingerprint,
        snippetHash: hash.digest("hex"),
        model: cliCacheModel,
      });
      return { finding, snippet, sourceLength, cacheKey };
    });

    const cacheHits = await readReviewerCacheBatch(
      keyed.map((k) => k.cacheKey), cliCacheModel,
    );
    const misses: ReviewEntry[] = [];
    for (const entry of keyed) {
      const cached = cacheHits.get(entry.cacheKey);
      if (cached) {
        applyReviewerResult(entry.finding, validateReviewerDecision(cached, entry));
        touched.add(entry.finding.id);
        continue;
      }
      misses.push(entry);
    }

    // Single-flight admission: only review keys we won the lock for; defer the rest.
    const wonLocks = await acquireReviewerLocks(misses.map((m) => m.cacheKey));
    const acquiredLockKeys = [...wonLocks];
    const uncached = misses.filter((m) => wonLocks.has(m.cacheKey));
    const deferred = misses.filter((m) => !wonLocks.has(m.cacheKey));

    // Hold the won locks across the whole reviewing region; release them in finally
    // so an exception in the batch loop can't leak them until the 60s TTL reclaims.
    try {
      for (
        let batchIdx = 0;
        batchIdx < uncached.length;
        batchIdx += REVIEWER_BATCH_SIZE
      ) {
        // A canceled run buys no further reviewer calls.
        if (ctx.signal?.aborted) throw new AuditCanceledError();

        // One progress tick per reviewer batch (batchIdx steps by REVIEWER_BATCH_SIZE,
        // so this fires every iteration).
        ctx.heartbeat?.();

        const batch = uncached.slice(batchIdx, batchIdx + REVIEWER_BATCH_SIZE);
        const batchPrompt = buildReviewerBatchPrompt(batch);
        const estimated = estimateCost(
          qualityModel,
          Math.ceil(batchPrompt.length / 4),
          100 * batch.length,
        );
        // Warn once when managed reviewer spend crosses 80% of the
        // budget, before the budget is fully exhausted — so a truncated refinement
        // is foreseeable rather than silent.
        if (managedSpend && !nearLimitWarned && budget.isNearLimit()) {
          nearLimitWarned = true;
          log.warn("[RefinementReviewer] Budget approaching limit", {
            auditRunId: ctx.auditRunId,
            spent: budget.total().toString(),
            limit: budget.limitUsd().toString(),
          });
        }
        if (managedSpend && !budget.claim(estimated)) {
          ctx.telemetry.status = "PARTIAL_FAILED";
          // Record why the refinement is truncated so the skipped findings are
          // explainable. Findings from this batch onward are not
          // reviewed; the diagnostic surfaces in the rule outcome AND — because the
          // outcomes themselves are not persisted — the signal is also written to
          // telemetry.summary, which persistRefinement stores on
          // AuditRefinementRun.summary (the durable, queryable surface).
          if (!diagnostics.includes("reviewer_budget_exhausted")) {
            diagnostics.push("reviewer_budget_exhausted");
          }
          const skippedFindingCount = uncached.length - batchIdx;
          ctx.telemetry.summary = {
            ...(ctx.telemetry.summary ?? {}),
            reviewerBudgetExhausted: true,
            reviewerBudgetSkippedFindings: skippedFindingCount,
          };
          log.warn(
            "[RefinementReviewer] Budget exhausted; skipping remaining findings",
            {
              auditRunId: ctx.auditRunId,
              spent: budget.total().toString(),
              limit: budget.limitUsd().toString(),
              skippedFindingCount,
            },
          );
          break;
        }

        // At the call cap the refinement stops the same way as on an exhausted
        // budget, with its own diagnostic and summary keys.
        if (!callCap.claim()) {
          ctx.telemetry.status = "PARTIAL_FAILED";
          if (!diagnostics.includes("reviewer_call_cap_reached")) {
            diagnostics.push("reviewer_call_cap_reached");
          }
          const skippedFindingCount = uncached.length - batchIdx;
          ctx.telemetry.summary = {
            ...(ctx.telemetry.summary ?? {}),
            reviewerCallCapReached: true,
            reviewerCallCapSkippedFindings: skippedFindingCount,
          };
          log.warn(
            "[RefinementReviewer] Call cap reached; skipping remaining findings",
            {
              auditRunId: ctx.auditRunId,
              maxCalls,
              skippedFindingCount,
            },
          );
          break;
        }

        const response = await reviewFindingsBatch(
          batch.map(({ finding, snippet, sourceLength }) => ({
            findingId: finding.id,
            finding,
            snippet,
            sourceLength,
          })),
          {
            userId: ctx.userId,
            projectId: ctx.projectId,
            auditRunId: ctx.auditRunId,
          },
          ctx.repoPath,
          ctx.engine,
          { keySource: ctx.keySource, apiKey: ctx.apiKey },
          ctx.model ?? undefined,
          ctx.signal,
        );

        ctx.telemetry.reviewerCallsCount += 1;

        if (!response.ok) {
          // The batch produced no usable verdicts (API threw, or the output was
          // unparseable). Any real spend is already captured in api_usage by
          // reviewFindingsBatch; don't add a pre-flight estimate on top, or the
          // telemetry cost drifts above what was actually billed.
          ctx.telemetry.reviewerCallsFailed += 1;
          ctx.telemetry.status = "PARTIAL_FAILED";
          continue;
        }

        // CLI and BYOK calls cost the platform nothing — keep the token counts
        // (already recorded by reviewFindingsBatch with costUsdOverride: 0) but skip
        // the telemetry add so reviewerCostUsd reconciles with SUM(api_usage.costUsd).
        // Same predicate as the recordUsage override (viaCli || keySource==="byok").
        const platformPays = !response.viaCli && ctx.keySource !== "byok";
        if (platformPays) {
          const realCost =
            response.inputTokens > 0 || response.outputTokens > 0
              ? estimateCost(
                  qualityModel,
                  response.inputTokens,
                  response.outputTokens,
                  response.cacheReadTokens,
                  response.cacheCreationTokens,
                )
              : estimated;
          actualReviewerCost = actualReviewerCost.plus(realCost);
          ctx.telemetry.reviewerCostUsd = actualReviewerCost.toString();
        }

        const batchById = new Map(
          batch.map((entry) => [entry.finding.id, entry]),
        );
        // A repeated ID has no authoritative verdict. Resolve the whole
        // batch before a decision can change visibility or reach the cache.
        const decisions = new Map<string, ReviewerBatchResult | null>();

        for (const result of response.results) {
          if (!result.findingId || !batchById.has(result.findingId)) {
            log.warn(
              "[RefinementReviewer] ignoring reviewer result for unknown finding",
              {
                findingId: result.findingId || null,
              },
            );
            continue;
          }

          decisions.set(result.findingId, decisions.has(result.findingId) ? null : result);
        }

        for (const entry of batch) {
          const result = decisions.get(entry.finding.id);
          if (!result) {
            log.warn(
              result === null
                ? "[RefinementReviewer] ignoring duplicate finding in batch response"
                : "[RefinementReviewer] reviewer omitted finding from batch response",
              { findingId: entry.finding.id },
            );
            continue;
          }
          applyReviewerResult(entry.finding, result);
          await writeReviewerCache(entry.cacheKey, {
            verdict: result.verdict,
            reason: result.reason,
            citation: result.citation,
            reviewedSeverity: result.reviewedSeverity,
            modelVersion: cliCacheModel ?? response.modelVersion,
          });
          touched.add(entry.finding.id);
        }
      }

      // Single-flight tail: findings whose lock was held by a concurrent run were not
      // reviewed above. Re-read the cache once — the lock owner has likely written the
      // verdict by now — and apply any that landed. Leftovers stay unreviewed this run
      // (raw fallback), but the LLM was called only once across both runs.
      if (deferred.length > 0) {
        const refreshed = await readReviewerCacheBatch(
          deferred.map((d) => d.cacheKey), cliCacheModel,
        );
        for (const entry of deferred) {
          const cached = refreshed.get(entry.cacheKey);
          if (cached) {
            applyReviewerResult(entry.finding, validateReviewerDecision(cached, entry));
            touched.add(entry.finding.id);
          }
        }
      }
    } finally {
      restoreStoredVerifications(ctx.findings, touched);
      // Release the locks we won so a follow-up run isn't blocked for the full TTL.
      await releaseReviewerLocks(acquiredLockKeys);
    }

    return {
      ruleId: "reviewer.review_findings",
      phase: "reviewer",
      findingsTouched: touched.size,
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
      metadata: {
        reviewerCostUsd: actualReviewerCost.toString(),
      },
    };
  },
};

/**
 * A stored severity override needs evidence even when an earlier verdict
 * was already uncertain. Check before any key, eligibility or budget skip.
 * A supported contradiction can keep a reopened finding hidden without a call.
 */
function recheckStoredDecisions(findings: RefinedFindingState[], touched: Set<string>) {
  for (const finding of findings) {
    if (finding.reviewerVerdict === null || finding.duplicateOfId) continue;

    if (!isCitationInSnippet(finding.reviewerCitation, getReviewerSnippet(finding))) {
      if (finding.reviewerVerdict === "UNCERTAIN" && finding.reviewedSeverity === null) continue;
      finding.reviewerVerdict = "UNCERTAIN";
      finding.reviewedSeverity = null;
      touched.add(finding.id);
    } else if (
      finding.reviewerVerdict === "CONTRADICTED" &&
      (finding.qualityStatus === null || finding.qualityStatus === "WEAK_EVIDENCE")
    ) {
      finding.qualityStatus = "CONTRADICTED";
      finding.visibleInReport = false;
      touched.add(finding.id);
    }
  }
}

/**
 * Keep weak findings eligible for a fresh decision, even at MEDIUM severity.
 * Only a verification left in place after review can override weak evidence.
 * A whole-run recheck has validated it. A scoped run preserves it as stored.
 */
function restoreStoredVerifications(findings: RefinedFindingState[], touched: Set<string>) {
  for (const finding of findings) {
    if (
      finding.duplicateOfId ||
      finding.reviewerVerdict !== "VERIFIED" ||
      finding.qualityStatus !== "WEAK_EVIDENCE"
    ) continue;
    finding.qualityStatus = "VERIFIED";
    finding.visibleInReport = true;
    touched.add(finding.id);
  }
}

function buildReviewerBatchPrompt(
  batch: Array<{
    finding: {
      id: string;
      title: string;
      severity: string;
      description: string;
      filePath: string | null;
      lineNumber: number | null;
    };
    snippet: string;
  }>,
) {
  return JSON.stringify(
    {
      findings: batch.map(({ finding, snippet }) => ({
        findingId: finding.id,
        title: finding.title,
        severity: finding.severity,
        description: finding.description,
        filePath: finding.filePath,
        lineNumber: finding.lineNumber,
        snippet,
      })),
    },
    null,
    2,
  );
}

// No title+description fallback: by construction, everything
// selectFindingsForReviewer lets through has either a real codeSnippet or
// evidence backfilled by evidence.reviewer_evidence_backfill (Option A+) —
// findings with neither are marked skip_no_evidence/skip_absence_claim and
// the selector excludes them before this ever runs.
function getReviewerSnippet(finding: RefinedFindingState) {
  if (finding.codeSnippet) return truncateForReviewer(finding.codeSnippet);
  const snippet = finding.reviewerEvidence ?? "";
  return { snippet, sourceLength: finding.reviewerEvidenceSourceLength ?? snippet.length };
}

function applyReviewerResult(
  finding: RefinedFindingState,
  { verdict, reason, citation, reviewedSeverity }: Omit<ReviewerBatchResult, "findingId">,
) {
  finding.reviewerVerdict = verdict;
  finding.reviewerReason = reason;
  finding.reviewerCitation = citation;
  finding.reviewedSeverity = reviewedSeverity;
  finding.qualityReasons = [
    ...new Set([...finding.qualityReasons, "reviewer.review_findings"]),
  ];

  // Defense-in-depth: even if a deterministic-CONTRADICTED leaks through the
  // selector (e.g. cached pre-fix entries), never let the reviewer "rehabilitate"
  // it. Same for REDACTED/DUPLICATE/HIDDEN_FROM_REPORT — those are orthogonal
  // signals the reviewer is not authorized to override.
  if (
    finding.qualityStatus === "CONTRADICTED" ||
    finding.qualityStatus === "REDACTED" ||
    finding.qualityStatus === "DUPLICATE" ||
    finding.qualityStatus === "HIDDEN_FROM_REPORT"
  ) {
    return;
  }

  // UNCERTAIN changes neither the status nor the visibility. The deterministic
  // rules decide: a finding they mark as weak stays hidden, any other stays visible.
  if (verdict === "CONTRADICTED") {
    finding.qualityStatus = "CONTRADICTED";
    finding.visibleInReport = false;
  } else if (verdict === "VERIFIED") {
    finding.qualityStatus = "VERIFIED";
    finding.visibleInReport = true;
  }
}
