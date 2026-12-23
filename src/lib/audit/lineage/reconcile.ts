import {
  type AuditDomain,
  type FindingLineageStatus,
  type FindingSeverity,
  type FindingSource,
  FindingStatus,
} from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { resolveClaudeKeyForRun, type ClaudeKeySource } from "@/lib/audit/anthropic-key";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { WRITE_CLOSED_STATUSES } from "@/lib/audit/run-statuses";
import { rescanFindings, type FindingForRescan, type RescanRunResult } from "@/lib/audit/rescan";
import { getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { withAuditRunHeartbeat } from "@/lib/audit/run-heartbeat";
import { normalizeAuditEngine } from "@/lib/audit/backend";
import { isAnthropicKeyEngine } from "@/lib/audit/engine-helpers";
import { severityOrder } from "@/lib/findings/grade";
import { copyFingerprint } from "@/lib/audit/fingerprint";
import { isSamePlace } from "../domain-match/move-marks";
import { computeLineageKey } from "./key";
import { matchDeterministic, type DeterministicMatchResult } from "./match";
import { matchSemantic, type SemanticMatchContext } from "./match-semantic";
import { rescoreAfterReconcile } from "./reconcile-scoring";

const MAX_RECONCILE_FINDINGS = 5000;

export interface ReconcileFinding {
  id: string;
  domain: AuditDomain;
  title: string;
  description: string;
  severity: FindingSeverity;
  reviewedSeverity: FindingSeverity | null;
  category: string;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  findingRef: string | null;
  source: FindingSource;
  sourceMetadata: unknown;
}

export interface ReconcileFreshFinding extends ReconcileFinding {
  status: FindingStatus;
  auditResultId: string;
  visibleInReport: boolean;
}

export interface ReconcilePrevFinding extends ReconcileFinding {
  status: FindingStatus;
  visibleInReport: boolean;
  acceptedRiskId: string | null;
}

export interface ComparisonSummary {
  resolvedCount: number;
  carriedCount: number;
  newCount: number;
  /** Prev findings left un-rescanned because the rescan budget ran out.
   *  Present only when > 0; they degrade to STILL_PRESENT (carried over). */
  rescanDroppedDueToBudget?: number;
  /** Prev findings left un-rescanned at the rescan call cap
   *  (`AUDIT_RECONCILE_RESCAN_MAX_CALLS`). Present only when > 0; they carry over. */
  rescanDroppedDueToCallCap?: number;
  /** Fresh findings left unmatched at the semantic match call cap
   *  (`AUDIT_RECONCILE_MATCH_MAX_CALLS`). Present only when > 0; they count as NEW. */
  semanticUnmatchedDueToCallCap?: number;
}

/** A copy-forward finding to create on run N (carry-over or resolved). */
export interface CopyForwardEntry {
  kind: "carry_over" | "resolved";
  lineageKey: string;
  canonicalDomain: AuditDomain;
  canonicalTitle: string;
  auditResultId: string;
  source: FindingSource;
  severity: FindingSeverity;
  reviewedSeverity: FindingSeverity | null;
  category: string;
  title: string;
  description: string;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  findingRef: string | null;
  status: FindingStatus;
  lineageStatus: FindingLineageStatus;
  visibleInReport: boolean;
  resolvedAt: Date | null;
  sourceMetadata: unknown;
  carriedFromFindingId: string;
  // Lineage upsert hints (used only when the lineage row is brand new).
  firstSeenRunIdIfNew: string;
  firstSeenAtIfNew: Date;
  incrementsOccurrence: boolean;
  initialOccurrence: number;
}

/** An existing fresh finding promoted to NEW (gets a lineage + denorm fields). */
export interface NewEntry {
  freshId: string;
  lineageKey: string;
  canonicalDomain: AuditDomain;
  canonicalTitle: string;
  firstSeenRunIdIfNew: string;
  firstSeenAtIfNew: Date;
}

/** A fresh finding suppressed because a terminal prev finding shares its key. */
export interface SuppressedEntry extends NewEntry {
  markMovedFromId: string;
  sourceIds: string[];
  reason: "false_positive" | "accepted_risk";
  acceptedRiskId: string | null;
}

export interface ReconcilePlan {
  copies: CopyForwardEntry[];
  news: NewEntry[];
  suppressed: SuppressedEntry[];
  /** Fresh findings to hide (matched duplicates of a carried-over prev finding). */
  hiddenFreshIds: string[];
  summary: ComparisonSummary;
}

export interface PlanReconcileInput {
  runId: string;
  previousRunId: string;
  prevRunCompletedAt: Date | null;
  now: Date;
  resultIdByDomain: Map<AuditDomain, string>;
  freshFindings: ReconcileFreshFinding[];
  prevFindings: ReconcilePrevFinding[];
  reverifyTargets: ReconcilePrevFinding[];
  deterministic: DeterministicMatchResult<ReconcileFreshFinding, ReconcilePrevFinding>;
  semanticMatches: { freshId: string; previousId: string }[];
  verdicts: Map<string, "FIXED" | "STILL_PRESENT">;
}

const REVERIFY_STATUSES = new Set<FindingStatus>([
  FindingStatus.OPEN,
  FindingStatus.RESOLVED,
]);
const SUPPRESSION_STATUSES = new Set<FindingStatus>([
  FindingStatus.FALSE_POSITIVE,
  FindingStatus.ACCEPTED_RISK,
]);

export function partitionPrevFindings(prevFindings: ReconcilePrevFinding[]): {
  reverifyTargets: ReconcilePrevFinding[];
  suppressionSet: ReconcilePrevFinding[];
} {
  const reverifyTargets: ReconcilePrevFinding[] = [];
  const suppressionSet: ReconcilePrevFinding[] = [];
  for (const finding of prevFindings) {
    if (finding.visibleInReport && REVERIFY_STATUSES.has(finding.status)) {
      reverifyTargets.push(finding);
    } else if (SUPPRESSION_STATUSES.has(finding.status)) {
      suppressionSet.push(finding);
    }
    // FIXED (and hidden non-terminal) prev findings are left alone.
  }
  return { reverifyTargets, suppressionSet };
}

function higherSeverity(left: FindingSeverity, right: FindingSeverity): FindingSeverity {
  return severityOrder.indexOf(left) < severityOrder.indexOf(right) ? left : right;
}

// A normalized key is only a shortlist. Transfer a unanimous mark at the
// exact stored location, never across a path normalization or a category change.
function matchingMark(
  fresh: ReconcileFreshFinding,
  candidates: ReconcilePrevFinding[],
  entry: NewEntry
): SuppressedEntry | null {
  if (fresh.status !== FindingStatus.OPEN) return null;
  const sources = candidates.filter((prev) => isSamePlace(prev, fresh));
  const origin = sources[0];
  if (!origin || !SUPPRESSION_STATUSES.has(origin.status)) return null;
  const accepted = origin.status === FindingStatus.ACCEPTED_RISK;
  if (!sources.every((prev) =>
    prev.status === origin.status && (!accepted || prev.acceptedRiskId === origin.acceptedRiskId)
  )) return null;
  return {
    ...entry,
    reason: accepted ? "accepted_risk" : "false_positive",
    acceptedRiskId: accepted ? origin.acceptedRiskId : null,
    markMovedFromId: origin.id,
    sourceIds: sources.map((prev) => prev.id),
  };
}

/**
 * Pure merge step (no I/O). Applies the case table to fresh + previous
 * findings and produces a plan the caller persists. Occurrence counters and
 * lineage ids are resolved during application (they depend on existing DB rows).
 */
export function planReconcile(input: PlanReconcileInput): ReconcilePlan {
  const {
    runId,
    previousRunId,
    prevRunCompletedAt,
    now,
    resultIdByDomain,
    prevFindings,
    deterministic,
    semanticMatches,
    verdicts,
  } = input;

  // Keyed by lineageKey so multiple previous findings that collapse to the same
  // key (e.g. same title/file at different lines) yield exactly one copy.
  const copyByKey = new Map<string, CopyForwardEntry>();
  const news: NewEntry[] = [];
  const suppressed: SuppressedEntry[] = [];

  const firstSeenIfNew = prevRunCompletedAt ?? now;

  const suppressionByKey = new Map<string, ReconcilePrevFinding[]>();
  for (const prev of prevFindings) {
    if (!SUPPRESSION_STATUSES.has(prev.status) && prev.status !== FindingStatus.FIXED) continue;
    const key = computeLineageKey(prev);
    const group = suppressionByKey.get(key);
    if (group) group.push(prev);
    else suppressionByKey.set(key, [prev]);
  }

  const matchedPrevIds = new Set<string>();
  const matchedFreshIds = new Set<string>();

  const recordGroup = (group: ReconcileFreshFinding[]) => {
    let highest: FindingSeverity | null = null;
    for (const fresh of group) {
      if (!fresh.visibleInReport) continue;
      matchedFreshIds.add(fresh.id);
      const severity = fresh.reviewedSeverity ?? fresh.severity;
      highest = highest === null ? severity : higherSeverity(highest, severity);
    }
    return highest;
  };

  const addCopyForPrev = (
    prev: ReconcilePrevFinding,
    freshSeverity: FindingSeverity | null
  ) => {
    const verdict = verdicts.get(prev.id) ?? "STILL_PRESENT";
    const hasFresh = freshSeverity !== null;
    // STILL_PRESENT, or FIXED-but-fresh-re-emits (conflict → still-present wins).
    const carryOver = verdict === "STILL_PRESENT" || hasFresh;
    const key = computeLineageKey(prev);
    const auditResultId = resultIdByDomain.get(prev.domain);
    if (!auditResultId) {
      log.warn("[Reconcile] No run-N AuditResult for domain; skipping copy", {
        runId,
        domain: prev.domain,
        prevFindingId: prev.id,
      });
      return;
    }

    matchedPrevIds.add(prev.id);

    // Keep the maximum across all evidence even when the same lineage key
    // appears in separate semantic groups or a carry replaces a resolution.
    const existing = copyByKey.get(key);
    let highest = prev.reviewedSeverity ?? prev.severity;
    if (freshSeverity) highest = higherSeverity(highest, freshSeverity);
    if (existing) {
      highest = higherSeverity(highest, existing.reviewedSeverity ?? existing.severity);
      if (!(carryOver && existing.kind === "resolved")) {
        if (highest !== existing.severity || existing.reviewedSeverity !== null) {
          existing.reviewedSeverity = highest;
        }
        return;
      }
    }

    copyByKey.set(key, {
      kind: carryOver ? "carry_over" : "resolved",
      lineageKey: key,
      canonicalDomain: prev.domain,
      canonicalTitle: prev.title,
      auditResultId,
      source: prev.source,
      severity: prev.severity,
      reviewedSeverity: prev.reviewedSeverity == null && highest === prev.severity ? null : highest,
      category: prev.category,
      title: prev.title,
      description: prev.description,
      filePath: prev.filePath,
      lineNumber: prev.lineNumber,
      codeSnippet: prev.codeSnippet,
      suggestion: prev.suggestion,
      findingRef: prev.findingRef,
      status: carryOver ? FindingStatus.OPEN : FindingStatus.FIXED,
      lineageStatus: carryOver ? "CARRIED_OVER" : "RESOLVED",
      visibleInReport: true,
      resolvedAt: carryOver ? null : now,
      sourceMetadata: prev.sourceMetadata,
      carriedFromFindingId: prev.id,
      firstSeenRunIdIfNew: previousRunId,
      firstSeenAtIfNew: firstSeenIfNew,
      incrementsOccurrence: carryOver,
      initialOccurrence: carryOver ? 2 : 1,
    });
  };

  // 1. Deterministic matches: each group has prev (shared key) + fresh dups.
  for (const group of deterministic.matched) {
    const highest = recordGroup(group.fresh);
    for (const prev of group.previous) {
      addCopyForPrev(prev, highest);
    }
  }

  // 2. Semantic matches over residuals (fresh wording drift vs prev).
  const freshById = new Map(input.freshFindings.map((f) => [f.id, f]));
  const prevById = new Map(input.reverifyTargets.map((p) => [p.id, p]));
  for (const match of semanticMatches) {
    const prev = prevById.get(match.previousId);
    const fresh = freshById.get(match.freshId);
    if (!prev || !fresh?.visibleInReport || matchedFreshIds.has(fresh.id)) continue;
    addCopyForPrev(prev, recordGroup([fresh]));
  }

  // 3. Residual previous reverify-targets with no fresh match at all.
  for (const prev of deterministic.residualPrev) {
    if (matchedPrevIds.has(prev.id)) continue;
    addCopyForPrev(prev, null);
  }

  // 4. Residual fresh: suppressed (terminal key) or genuinely NEW.
  for (const fresh of input.freshFindings) {
    // Refinement-hidden fresh findings (CONTRADICTED / DUPLICATE / WEAK_EVIDENCE)
    // are not in the report — they must never become NEW (which would inflate
    // newCount and create phantom lineage rows).
    if (!fresh.visibleInReport) continue;
    if (matchedFreshIds.has(fresh.id)) continue;
    if (!REVERIFY_STATUSES.has(fresh.status)) continue;
    const key = computeLineageKey(fresh);
    const entry: NewEntry = {
      freshId: fresh.id,
      lineageKey: key,
      canonicalDomain: fresh.domain,
      canonicalTitle: fresh.title,
      firstSeenRunIdIfNew: runId,
      firstSeenAtIfNew: now,
    };
    const mark = matchingMark(fresh, suppressionByKey.get(key) ?? [], entry);
    if (mark) suppressed.push(mark);
    else news.push(entry);
  }

  const copies = [...copyByKey.values()];
  const summary: ComparisonSummary = {
    resolvedCount: copies.filter((c) => c.kind === "resolved").length,
    carriedCount: copies.filter((c) => c.kind === "carry_over").length,
    newCount: news.length,
  };

  return { copies, news, suppressed, hiddenFreshIds: [...matchedFreshIds], summary };
}

/**
 * Between steps, stop once the run's signal is aborted. The run watcher aborts
 * with no reason, so `signal.throwIfAborted()` would throw a DOMException; this
 * keeps the between-step cancel on `AuditCanceledError`. A call in flight can
 * still reject with its transport's own abort error, so the catches classify a
 * cancel by the signal too (`rethrowIfCanceled`).
 */
function throwIfCanceled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AuditCanceledError();
}

/**
 * Run-level comparative reconcile. Idempotent via `AuditRun.reconciledAt`, so a
 * watchdog re-queue while in RECONCILING re-enters safely without double-copying.
 *
 * `options.signal` is the run's cancellation signal. It reaches the semantic
 * match and the rescan, and reconcile checks it between steps. A canceled or
 * failed run gets no write: the apply transaction rolls back.
 */
export async function reconcileCrossRun(
  auditRunId: string,
  options?: { signal?: AbortSignal }
): Promise<ComparisonSummary | null> {
  const signal = options?.signal;
  const run = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    include: {
      project: {
        select: { id: true, userId: true, useByok: true, repoType: true, repoPath: true },
      },
    },
  });
  if (!run) throw new Error(`Audit run ${auditRunId} not found`);
  if (!run.previousRunId) {
    log.info("[Reconcile] No previousRunId; nothing to reconcile", { auditRunId });
    return null;
  }
  if (run.reconciledAt) {
    log.info("[Reconcile] Already reconciled; skipping (idempotent)", { auditRunId });
    return (run.comparisonSummary as ComparisonSummary | null) ?? null;
  }

  const projectId = run.project.id;
  const previousRunId = run.previousRunId;
  const now = new Date();

  const [freshRows, prevRows, resultRows, prevRun] = await Promise.all([
    loadFindings(auditRunId),
    loadFindings(previousRunId),
    prisma.auditResult.findMany({
      // Live results only — a soft-deleted (superseded) result for the
      // same domain must not win the resultIdByDomain map, or carried-over copies
      // would attach to a soft-deleted result and vanish from every live read.
      where: { auditRunId, deletedAt: null },
      select: { id: true, auditPrompt: { select: { domain: true } } },
      take: 100,
    }),
    prisma.auditRun.findUnique({
      where: { id: previousRunId },
      select: { completedAt: true },
    }),
  ]);

  // Only visible fresh findings participate in reconcile. Refinement-hidden
  // findings (CONTRADICTED / DUPLICATE / WEAK_EVIDENCE) must not match prev
  // findings (a contradicted re-emission would wrongly flip a FIXED verdict to
  // carry-over) nor become NEW. planReconcile defends again in the NEW loop.
  const freshFindings = freshRows.filter((r) => r.visibleInReport).map(toFresh);
  const prevFindings = prevRows.map(toPrev);
  const resultIdByDomain = new Map<AuditDomain, string>();
  for (const result of resultRows) {
    resultIdByDomain.set(result.auditPrompt.domain, result.id);
  }

  const { reverifyTargets, suppressionSet } = partitionPrevFindings(prevFindings);
  const triagedKeys = new Set(suppressionSet.map(computeLineageKey));

  // Coarse monotonic progress across reconcile stages (deterministic
  // match → semantic match → rescan → apply). The heartbeat advances lastProgressAt
  // as each stage completes, so a stage that wedges (despite the 120s quality-call
  // bound) leaves it flat and the watchdog can recover the run.
  let reconcileProgress = 0;

  // Heartbeat across the whole reconcile (re-verify LLM batches + semantic match
  // + the apply transaction) so a long comparative run never false-fires the
  // 60-min RECONCILING stale window.
  return withAuditRunHeartbeat(auditRunId, async () => {
    const engine = normalizeAuditEngine(run.engine) ?? undefined;
    // Resolve the run's key source once so reconcile quality calls (semantic
    // match + rescan) run on the run's own key — a BYOK API run must not burn
    // managed platform credit here. CLI engines never touch the API key.
    //
    // A BYOK key that has gone invalid since the audit must NOT abort the run
    // (and must NOT silently fall back to managed credit): degrade to
    // deterministic-only reconcile with conservative carry-over — the same
    // STILL_PRESENT default rescan applies when a batch fails. No quality call
    // is made, so no platform credit is spent on the user's behalf.
    let keyConfigForCalls: { keySource: ClaudeKeySource; apiKey?: string } | undefined;
    let qualityEnabled = true;
    if (isAnthropicKeyEngine(run.engine)) {
      try {
        // Payer follows the run's immutable keySource, not the
        // mutable project.useByok — a BYOK run must not spend managed credit here.
        const keyConfig = await resolveClaudeKeyForRun(run);
        keyConfigForCalls = { keySource: keyConfig.source, apiKey: keyConfig.apiKey };
      } catch (error) {
        qualityEnabled = false;
        log.warn(
          "[Reconcile] BYOK key resolution failed; degrading to deterministic-only reconcile (conservative carry-over, no platform credit spent)",
          {
            auditRunId,
            reason: error instanceof Error ? error.message : String(error),
          }
        );
      }
    } else {
      keyConfigForCalls = { keySource: "managed" };
    }

    // Hybrid matching: deterministic key first, semantic only on the residual.
    const deterministic = matchDeterministic(
      freshFindings.filter((finding) => REVERIFY_STATUSES.has(finding.status)),
      reverifyTargets
    );
    // A re-emitted triage key must pass the exact location check or remain
    // NEW. A semantic match against an unrelated issue must not hide it.
    const semanticCandidates = deterministic.residualFresh.filter(
      (fresh) => !triagedKeys.has(computeLineageKey(fresh))
    );
    reconcileProgress += 1; // Deterministic match done
    throwIfCanceled(signal);
    // Only unmatched previous findings can reach a semantic call or rescan.
    // A disabled quality pass must still carry those rows forward without a checkout.
    if (qualityEnabled && deterministic.residualPrev.length > 0) {
      // Without a checkout, use the same conservative carry-over as when
      // the reviewer is unavailable. No rescan can establish a fix.
      qualityEnabled = await ensureSafeClone(run.project, signal);
      if (!qualityEnabled) {
        log.warn("[Reconcile] Checkout missing, retaining unmatched findings", { auditRunId });
      }
    }
    const localPath = resolveLocalPath(run.project);
    const semanticCtx: SemanticMatchContext = {
      previousRunId,
      repoPath: localPath,
      engine,
      model: run.engineModel ?? undefined,
      keyConfig: keyConfigForCalls,
      usage: { userId: run.project.userId, projectId, auditRunId },
      signal,
    };
    const semantic = qualityEnabled
      ? await matchSemantic(
          semanticCandidates.map((f) => ({
            id: f.id,
            lineageKey: computeLineageKey(f),
            domain: f.domain,
            auditResultId: f.auditResultId,
            filePath: f.filePath,
            title: f.title,
            description: f.description,
          })),
          deterministic.residualPrev.map((p) => ({
            id: p.id,
            domain: p.domain,
            filePath: p.filePath,
            title: p.title,
            description: p.description,
          })),
          semanticCtx
        )
      : { matches: [], droppedDueToBudget: 0, unmatchedDueToCallCap: 0, costUsd: "0" };
    reconcileProgress += 1; // Semantic match done
    throwIfCanceled(signal);
    const semanticPrevIds = new Set(semantic.matches.map((match) => match.previousId));
    const unmatchedPrev = deterministic.residualPrev.filter(
      (prev) => !semanticPrevIds.has(prev.id)
    );

    const forRescan: FindingForRescan[] = unmatchedPrev.map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      filePath: p.filePath,
      lineNumber: p.lineNumber,
      codeSnippet: p.codeSnippet,
      suggestion: p.suggestion,
      severity: p.severity,
      findingRef: p.findingRef,
    }));
    // Conservative degradation: with quality disabled (BYOK key failure) we run
    // no rescan, leaving verdicts empty so every unmatched prev finding carries
    // over (STILL_PRESENT) instead of being wrongly resolved.
    const rescanRun: RescanRunResult = qualityEnabled
      ? await rescanFindings(forRescan, localPath, {
          engine,
          model: run.engineModel ?? undefined,
          keyConfig: keyConfigForCalls,
          graphDbPath: getGraphStoreDbPath(projectId),
          usage: {
            userId: run.project.userId,
            projectId,
            auditRunId,
            trigger: "reconcile",
          },
          signal,
        })
      : { results: [], droppedDueToBudget: 0, droppedDueToCallCap: 0, costUsd: "0" };
    reconcileProgress += 1; // Rescan of unmatched prev findings done
    throwIfCanceled(signal);
    const verdicts = new Map<string, "FIXED" | "STILL_PRESENT">();
    for (const result of rescanRun.results) {
      // PARTIALLY_FIXED is treated as STILL_PRESENT per product decision.
      verdicts.set(result.findingId, result.verdict === "FIXED" ? "FIXED" : "STILL_PRESENT");
    }

    const plan = planReconcile({
      runId: auditRunId,
      previousRunId,
      prevRunCompletedAt: prevRun?.completedAt ?? null,
      now,
      resultIdByDomain,
      freshFindings,
      prevFindings,
      reverifyTargets,
      deterministic,
      semanticMatches: semantic.matches,
      verdicts,
    });

    // Surface a budget-exhausted rescan and a phase stopped at its call cap in
    // the persisted summary (additive JSON keys, not a migration). The
    // un-rescanned findings already carry over via the STILL_PRESENT default in
    // planReconcile, and the unmatched fresh findings count as NEW — this only
    // makes it visible.
    if (rescanRun.droppedDueToBudget > 0) {
      plan.summary.rescanDroppedDueToBudget = rescanRun.droppedDueToBudget;
    }
    if (rescanRun.droppedDueToCallCap > 0) {
      plan.summary.rescanDroppedDueToCallCap = rescanRun.droppedDueToCallCap;
    }
    if (semantic.unmatchedDueToCallCap > 0) {
      plan.summary.semanticUnmatchedDueToCallCap = semantic.unmatchedDueToCallCap;
    }

    const summary = await applyReconcilePlan(auditRunId, previousRunId, projectId, now, plan);
    reconcileProgress += 1; // Plan applied

    log.info("[Reconcile] Completed", {
      auditRunId,
      previousRunId,
      ...summary,
      semanticMatches: semantic.matches.length,
      droppedDueToBudget: semantic.droppedDueToBudget,
      rescanDroppedDueToBudget: rescanRun.droppedDueToBudget,
      rescanDroppedDueToCallCap: rescanRun.droppedDueToCallCap,
      semanticUnmatchedDueToCallCap: semantic.unmatchedDueToCallCap,
      rescanCostUsd: rescanRun.costUsd,
    });

    return summary;
  }, { getProgress: () => reconcileProgress });
}

async function applyReconcilePlan(
  auditRunId: string,
  previousRunId: string,
  projectId: string,
  now: Date,
  plan: ReconcilePlan
): Promise<ComparisonSummary> {
  return prisma.$transaction(async (tx) => {
    // Re-check the idempotency guard inside the transaction to defend against a
    // concurrent watchdog re-queue racing into reconcile.
    const fresh = await tx.auditRun.findUnique({
      where: { id: auditRunId },
      select: { reconciledAt: true, comparisonSummary: true },
    });
    if (fresh?.reconciledAt) {
      return (fresh.comparisonSummary as ComparisonSummary | null) ?? plan.summary;
    }

    // Only a copy replaces a fresh finding. Moved marks stay visible for triage.
    if (plan.hiddenFreshIds.length > 0) {
      await tx.finding.updateMany({
        where: { id: { in: plan.hiddenFreshIds } },
        data: { visibleInReport: false },
      });
    }

    const markedResultIds = new Set<string>();
    if (plan.suppressed.length > 0) {
      // The quality calls can take minutes. Check the sources again at write
      // time, including risk expiry. Legacy marks with no risk link are valid.
      const sources = await tx.finding.findMany({
        where: {
          id: { in: [...new Set(plan.suppressed.flatMap((entry) => entry.sourceIds))] },
          deletedAt: null,
          auditResult: { auditRunId: previousRunId, deletedAt: null, auditRun: { projectId } },
          OR: [
            { status: "FALSE_POSITIVE" },
            { status: "ACCEPTED_RISK", acceptedRiskId: null },
            {
              status: "ACCEPTED_RISK",
              acceptedRisk: {
                projectId, deletedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
              },
            },
          ],
        },
        select: { id: true, status: true, acceptedRiskId: true },
      });
      const liveById = new Map(sources.map((source) => [source.id, source]));
      for (const entry of plan.suppressed) {
        const status = entry.reason === "accepted_risk" ? "ACCEPTED_RISK" : "FALSE_POSITIVE";
        if (!entry.sourceIds.every((id) => {
          const source = liveById.get(id);
          return source?.status === status && source.acceptedRiskId === entry.acceptedRiskId;
        })) {
          plan.news.push(entry);
          plan.summary.newCount++;
          continue;
        }
        const moved = await tx.finding.updateManyAndReturn({
          where: {
            id: entry.freshId, status: "OPEN", deletedAt: null, visibleInReport: true,
            auditResult: { auditRunId, deletedAt: null },
          },
          data: { status, acceptedRiskId: entry.acceptedRiskId, markMovedFromId: entry.markMovedFromId },
          select: { auditResultId: true },
        });
        if (moved.length) markedResultIds.add(moved[0].auditResultId);
      }
    }

    // Carry-over + resolved copies: upsert lineage, then create the run-N copy.
    for (const copy of plan.copies) {
      const lineage = await upsertLineage(tx, projectId, auditRunId, now, {
        lineageKey: copy.lineageKey,
        canonicalDomain: copy.canonicalDomain,
        canonicalTitle: copy.canonicalTitle,
        currentStatus: copy.status,
        resolvedAt: copy.resolvedAt,
        firstSeenRunIdIfNew: copy.firstSeenRunIdIfNew,
        firstSeenAtIfNew: copy.firstSeenAtIfNew,
        incrementsOccurrence: copy.incrementsOccurrence,
        initialOccurrence: copy.initialOccurrence,
      });

      await tx.finding.create({
        data: {
          auditResultId: copy.auditResultId,
          source: copy.source,
          severity: copy.severity,
          reviewedSeverity: copy.reviewedSeverity,
          category: copy.category,
          title: copy.title,
          description: copy.description,
          filePath: copy.filePath,
          lineNumber: copy.lineNumber,
          codeSnippet: copy.codeSnippet,
          suggestion: copy.suggestion,
          findingRef: copy.findingRef,
          status: copy.status,
          visibleInReport: copy.visibleInReport,
          resolvedAt: copy.resolvedAt,
          fingerprint: copyFingerprint(copy.auditResultId, copy.carriedFromFindingId),
          sourceMetadata: serializeCarryMetadata(copy.sourceMetadata, copy.carriedFromFindingId),
          lineageId: lineage.id,
          lineageStatus: copy.lineageStatus,
          firstSeenAt: lineage.firstSeenAt,
          occurrenceCount: lineage.occurrenceCount,
        },
      });
    }

    // NEW fresh findings: attach lineage + denormalized age fields.
    for (const entry of plan.news) {
      const lineage = await upsertLineage(tx, projectId, auditRunId, now, {
        lineageKey: entry.lineageKey,
        canonicalDomain: entry.canonicalDomain,
        canonicalTitle: entry.canonicalTitle,
        currentStatus: FindingStatus.OPEN,
        resolvedAt: null,
        firstSeenRunIdIfNew: entry.firstSeenRunIdIfNew,
        firstSeenAtIfNew: entry.firstSeenAtIfNew,
        incrementsOccurrence: true,
        initialOccurrence: 1,
      });
      await tx.finding.update({
        where: { id: entry.freshId },
        data: {
          lineageId: lineage.id,
          lineageStatus: "NEW",
          firstSeenAt: lineage.firstSeenAt,
          occurrenceCount: lineage.occurrenceCount,
        },
      });
    }

    // Re-score domains now that carry-over findings have landed (they were added
    // after refinement's scoring phase). Final step before the summary is written.
    await rescoreAfterReconcile(tx, auditRunId, markedResultIds);

    // A canceled or failed run is terminal: reconcile persists nothing on it.
    // The run-row write is the guard. When a cancel committed first it matches
    // no row, and the throw rolls back every write above, so `reconciledAt`
    // stays null. When this transaction writes the row first, it holds the row
    // lock and the cancel waits for the commit.
    const runWrite = await tx.auditRun.updateMany({
      where: { id: auditRunId, status: { notIn: [...WRITE_CLOSED_STATUSES] } },
      data: {
        comparisonSummary: plan.summary as unknown as object,
        reconciledAt: now,
      },
    });
    if (runWrite.count === 0) throw new AuditCanceledError();

    return plan.summary;
  });
}

interface LineageUpsertInput {
  lineageKey: string;
  canonicalDomain: AuditDomain;
  canonicalTitle: string;
  currentStatus: FindingStatus;
  resolvedAt: Date | null;
  firstSeenRunIdIfNew: string;
  firstSeenAtIfNew: Date;
  incrementsOccurrence: boolean;
  initialOccurrence: number;
}

async function upsertLineage(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  projectId: string,
  runId: string,
  now: Date,
  input: LineageUpsertInput
): Promise<{ id: string; firstSeenAt: Date; occurrenceCount: number }> {
  const existing = await tx.findingLineage.findUnique({
    where: { projectId_lineageKey: { projectId, lineageKey: input.lineageKey } },
  });

  if (existing) {
    const occurrenceCount = input.incrementsOccurrence
      ? existing.occurrenceCount + 1
      : existing.occurrenceCount;
    const updated = await tx.findingLineage.update({
      where: { id: existing.id },
      data: {
        lastSeenRunId: runId,
        lastSeenAt: now,
        occurrenceCount,
        currentStatus: input.currentStatus,
        resolvedAt: input.resolvedAt,
      },
    });
    return {
      id: updated.id,
      firstSeenAt: updated.firstSeenAt,
      occurrenceCount: updated.occurrenceCount,
    };
  }

  const created = await tx.findingLineage.create({
    data: {
      projectId,
      lineageKey: input.lineageKey,
      canonicalTitle: input.canonicalTitle,
      canonicalDomain: input.canonicalDomain,
      firstSeenRunId: input.firstSeenRunIdIfNew,
      firstSeenAt: input.firstSeenAtIfNew,
      lastSeenRunId: runId,
      lastSeenAt: now,
      occurrenceCount: input.initialOccurrence,
      currentStatus: input.currentStatus,
      resolvedAt: input.resolvedAt,
    },
  });
  return {
    id: created.id,
    firstSeenAt: created.firstSeenAt,
    occurrenceCount: created.occurrenceCount,
  };
}

function serializeCarryMetadata(sourceMetadata: unknown, carriedFromFindingId: string): object {
  const base =
    sourceMetadata && typeof sourceMetadata === "object"
      ? (sourceMetadata as Record<string, unknown>)
      : {};
  return { ...base, carriedFromFindingId };
}

async function loadFindings(auditRunId: string) {
  const rows = await prisma.finding.findMany({
    where: { auditResult: { auditRunId, deletedAt: null }, deletedAt: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      auditResultId: true,
      severity: true,
      reviewedSeverity: true,
      status: true,
      source: true,
      category: true,
      title: true,
      description: true,
      filePath: true,
      lineNumber: true,
      codeSnippet: true,
      suggestion: true,
      findingRef: true,
      sourceMetadata: true,
      visibleInReport: true,
      acceptedRiskId: true,
      auditResult: { select: { auditPrompt: { select: { domain: true } } } },
    },
    take: MAX_RECONCILE_FINDINGS,
  });
  if (rows.length === MAX_RECONCILE_FINDINGS) {
    log.warn("[Reconcile] Hit finding load cap; some findings may be excluded", {
      auditRunId,
      cap: MAX_RECONCILE_FINDINGS,
    });
  }
  return rows;
}

type FindingRow = Awaited<ReturnType<typeof loadFindings>>[number];

function toFresh(row: FindingRow): ReconcileFreshFinding {
  return {
    id: row.id,
    auditResultId: row.auditResultId,
    status: row.status,
    visibleInReport: row.visibleInReport,
    domain: row.auditResult.auditPrompt.domain,
    title: row.title,
    description: row.description,
    severity: row.severity,
    reviewedSeverity: row.reviewedSeverity,
    category: row.category,
    filePath: row.filePath,
    lineNumber: row.lineNumber,
    codeSnippet: row.codeSnippet,
    suggestion: row.suggestion,
    findingRef: row.findingRef,
    source: row.source,
    sourceMetadata: row.sourceMetadata,
  };
}

function toPrev(row: FindingRow): ReconcilePrevFinding {
  return {
    id: row.id,
    domain: row.auditResult.auditPrompt.domain,
    title: row.title,
    description: row.description,
    severity: row.severity,
    reviewedSeverity: row.reviewedSeverity,
    category: row.category,
    filePath: row.filePath,
    lineNumber: row.lineNumber,
    codeSnippet: row.codeSnippet,
    suggestion: row.suggestion,
    findingRef: row.findingRef,
    source: row.source,
    sourceMetadata: row.sourceMetadata,
    status: row.status,
    visibleInReport: row.visibleInReport,
    acceptedRiskId: row.acceptedRiskId,
  };
}
