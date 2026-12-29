import { prisma } from "@/lib/prisma";
import { resolveClaudeKeyForRun, type ClaudeKeySource } from "@/lib/audit/anthropic-key";
import { resolveRunModel } from "@/lib/audit/cli-settings";
import { resolveAuditBackend } from "@/lib/audit/backend";
import type { LaunchSelection } from "@/lib/audit/launch-gate";
import { rethrowIfCanceled } from "@/lib/audit/cancellation";
import { isAnthropicKeyEngine } from "@/lib/audit/engine-helpers";
import { publicFailureText } from "@/lib/audit/failure-text";
import { watchRunCancellation } from "@/lib/audit/run-cancellation";
import { isEvaluatedResult } from "@/lib/audit/run-coverage";
import { withAuditRunHeartbeat } from "@/lib/audit/run-heartbeat";
import { ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { CloneMissingError } from "@/lib/github/errors";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";

import { persistRefinement } from "./persistence";
import { runPipeline } from "./pipeline";
import { lineContainsSignalRule } from "./rules/evidence/line-contains-signal";
import type {
  RefinedAuditResultState,
  RefinedFindingState,
  RefinementTelemetryState,
  RuleContext,
} from "./rules/types";

export * from "./pipeline";
export * from "./persistence";
export * from "./reviewer/budget";
export * from "./reviewer/cache";
export * from "./reviewer/client";
export * from "./reviewer/prompt";
export * from "./reviewer/selector";
export * from "./rules/registry";
export * from "./rules/types";
export * from "./telemetry";

export interface RefinementSummary {
  auditRunId: string;
  status: "COMPLETED" | "PARTIAL_FAILED" | "FAILED";
  findingsInput: number;
  findingsVisible: number;
  findingsHidden: number;
}

export async function refineAuditRun(
  auditRunId: string,
  options?: {
    scopeAuditResultId?: string;
    selection?: LaunchSelection;
    force?: boolean;
    signal?: AbortSignal;
  }
): Promise<RefinementSummary> {
  const run = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    include: {
      project: {
        select: {
          id: true,
          userId: true,
          useByok: true,
          repoType: true,
          repoPath: true,
          lastIndexedSha: true,
        },
      },
      refinementRun: true,
      results: {
        // Never refine soft-deleted (superseded) results or their findings.
        where: {
          deletedAt: null,
          // A COMPILED result is a checklist scorecard, graded
          // by its checks — every refinement rule (dedupe included) skips it.
          mode: "OPEN",
          ...(options?.scopeAuditResultId ? { id: options.scopeAuditResultId } : {}),
        },
        include: {
          auditPrompt: { select: { domain: true } },
          findings: { where: { deletedAt: null } },
        },
        take: 50,
      },
    },
  });
  if (!run) {
    throw new Error(`Audit run ${auditRunId} not found`);
  }

  if (
    !options?.scopeAuditResultId &&
    !options?.force &&
    run.refinementRun?.completedAt &&
    (run.refinementRun.status === "COMPLETED" ||
      run.refinementRun.status === "PARTIAL_FAILED")
  ) {
    return {
      auditRunId,
      status: run.refinementRun.status,
      findingsInput: run.refinementRun.findingsInput,
      findingsVisible: run.refinementRun.findingsVisible,
      findingsHidden: run.refinementRun.findingsHidden,
    };
  }

  const findings = run.results.flatMap((result) =>
    result.findings.map<RefinedFindingState>((finding) => ({
      id: finding.id,
      auditResultId: result.id,
      domain: result.auditPrompt.domain,
      status: finding.status,
      severity: finding.severity,
      reviewedSeverity: finding.reviewedSeverity,
      title: finding.title,
      description: finding.description,
      filePath: finding.filePath,
      lineNumber: finding.lineNumber,
      codeSnippet: finding.codeSnippet,
      suggestion: finding.suggestion,
      acceptedRiskId: finding.acceptedRiskId,
      sourceMetadata:
        finding.sourceMetadata && typeof finding.sourceMetadata === "object"
          ? (finding.sourceMetadata as Record<string, unknown>)
          : null,
      qualityStatus: finding.qualityStatus,
      visibleInReport: finding.visibleInReport,
      qualityReasons: Array.isArray(finding.qualityReasons)
        ? (finding.qualityReasons as string[])
        : [],
      redactionApplied: finding.redactionApplied,
      fingerprint: finding.fingerprint,
      duplicateGroupKey: finding.duplicateGroupKey,
      duplicateOfId: finding.duplicateOfId,
      reviewerVerdict: finding.reviewerVerdict,
      reviewerReason: finding.reviewerReason,
      reviewerCitation: finding.reviewerCitation,
      reviewerEvidence: null,
      reviewerEvidenceSource: null,
    }))
  );

  const results = run.results.map<RefinedAuditResultState>((result) => ({
    auditResultId: result.id,
    domainFailed: !isEvaluatedResult(result),
    domain: result.auditPrompt.domain,
    markdownRaw: result.markdownRaw,
    markdownRefined: result.markdownRefined ?? result.markdownRaw,
    grade: result.grade,
    gradeRefined: result.gradeRefined,
    cleanupEffort: result.cleanupEffort,
    score: result.score,
    scoreRefined: result.scoreRefined,
    refinedSeverityCounts:
      result.refinedSeverityCounts && typeof result.refinedSeverityCounts === "object"
        ? (result.refinedSeverityCounts as Record<string, unknown>)
        : null,
  }));

  const telemetry: RefinementTelemetryState = {
    status: "RUNNING",
    findingsInput: findings.length,
    findingsVisible: findings.filter((finding) => finding.visibleInReport).length,
    findingsHidden: findings.filter((finding) => !finding.visibleInReport).length,
    findingsRedacted: 0,
    findingsContradicted: 0,
    findingsWeakEvidence: 0,
    findingsAbsenceClaim: 0,
    findingsDuplicateCrossDomain: 0,
    reviewerCallsCount: 0,
    reviewerCallsFailed: 0,
    reviewerCostUsd: run.refinementRun?.reviewerCostUsd.toString() ?? "0",
    summary: options?.scopeAuditResultId ? { scopedRescans: [options.scopeAuditResultId] } : null,
  };

  // BYOK-aware backend resolution: a BYOK run with no platform key must resolve
  // the backend, not throw (mirrors runner.ts). Resolve the key config once here
  // so every quality call in the pipeline runs on the run's own key source.
  //
  // A BYOK key that has gone missing/invalid since the audit must NOT hard-fail
  // refinement (nor fall back to managed credit): mark the source "byok" with no
  // apiKey — the reviewer rule treats that as "skip quality review" and downgrades
  // to PARTIAL_FAILED (raw fallback served). The deterministic phases still run.
  const resolvedEngine = options?.selection?.engine ?? (
    await resolveAuditBackend(run.engine, { allowMissingApiKey: run.project.useByok })
  ).engine;
  const model = await resolveRunModel(
    resolvedEngine, options?.selection ? options.selection.engineModel : run.engineModel
  );
  let keyConfig: { source: ClaudeKeySource; apiKey?: string };
  if (isAnthropicKeyEngine(resolvedEngine)) {
    try {
      // A scoped re-audit can have a different payer from the full report.
      keyConfig = await resolveClaudeKeyForRun({
        keySource: options?.selection?.keySource ?? run.keySource,
        project: run.project,
      });
    } catch (error) {
      keyConfig = { source: "byok" };
      log.warn(
        "[Refinement] BYOK key resolution failed; skipping reviewer (PARTIAL_FAILED, raw fallback served)",
        { auditRunId, reason: error instanceof Error ? error.message : String(error) }
      );
    }
  } else {
    keyConfig = { source: "managed" };
  }

  // Monotonic progress counter, bumped once per reviewer batch via the
  // heartbeat tick below. The withAuditRunHeartbeat wrapper around runPipeline reads
  // it so lastProgressAt advances as batches complete; a wedged reviewer batch leaves
  // it flat and the watchdog detects the run as stale.
  let progressTicks = 0;

  // The evidence rules and the reviewer CLI read the code the audit read: the
  // run's working copy (filesystem) or managed clone (GitHub), never the host
  // source path or the repo URL stored on the project.
  const repoPath = resolveLocalPath(run.project);

  // The caller's signal when it has one (the audit worker, a re-audit that owns
  // its run). Otherwise a run that can still be canceled gets its own watcher.
  // A COMPLETED run cannot be canceled, so a re-run on it needs none.
  const ownWatcher =
    !options?.signal && run.status !== "COMPLETED"
      ? await watchRunCancellation(auditRunId)
      : null;
  const signal = options?.signal ?? ownWatcher?.signal;

  const context: RuleContext = {
    auditRunId,
    projectId: run.projectId,
    userId: run.project.userId,
    repoPath,
    // Prefer the indexed commit SHA so the reviewer cache invalidates when
    // repo state actually changes (branch name like "main" is stable forever).
    repoHead: run.project.lastIndexedSha ?? run.branch,
    branch: run.branch,
    engine: resolvedEngine,
    model,
    keySource: keyConfig.source,
    apiKey: keyConfig.apiKey,
    scopeAuditResultId: options?.scopeAuditResultId,
    fileCache: new Map(),
    findings,
    results,
    telemetry,
    heartbeat: () => {
      progressTicks += 1;
    },
    signal,
  };

  const startedAt = Date.now();
  log.info("[Refinement] started", {
    auditRunId,
    findingsInput: context.findings.length,
    scoped: options?.scopeAuditResultId ?? null,
  });

  try {
    // The heartbeat lives here (not at the worker call-site) so the
    // progress counter and its reader share scope. Every refineAuditRun caller —
    // the audit worker, the single-domain re-audit, the admin re-run — gets the
    // same progress-aware heartbeat for free.
    const pipeline = await withAuditRunHeartbeat(
      auditRunId,
      async () => {
        // Retention can remove a checkout between runs. Its absence says
        // nothing about the existence of the files cited by the findings.
        if (context.findings.length > 0 && !(await ensureSafeClone(run.project, signal))) {
          throw new CloneMissingError();
        }
        // After the clone check: a rerun that stops there changes no decision.
        if (options?.force && !options.scopeAuditResultId) {
          reopenReviewerDecisions(context.findings);
        }
        return runPipeline(undefined, context);
      },
      { getProgress: () => progressTicks }
    );
    const status = context.telemetry.status === "PARTIAL_FAILED" ? "PARTIAL_FAILED" : "COMPLETED";
    await persistRefinement(auditRunId, pipeline, status, null, options?.scopeAuditResultId);
    log.info("[Refinement] completed", {
      auditRunId,
      status,
      ruleCount: pipeline.outcomes.length,
      findingsInput: context.findings.length,
      findingsVisible: context.findings.filter((finding) => finding.visibleInReport).length,
      durationMs: Date.now() - startedAt,
    });
    return {
      auditRunId,
      status,
      findingsInput: context.findings.length,
      findingsVisible: context.findings.filter((finding) => finding.visibleInReport).length,
      findingsHidden: context.findings.filter((finding) => !finding.visibleInReport).length,
    };
  } catch (error) {
    // A canceled run is terminal: no FAILED refinement is written for it.
    rethrowIfCanceled(error, signal);
    const message = publicFailureText(error, {
      phase: "refinement", runId: auditRunId, projectId: run.projectId,
    });
    log.error("[Refinement] engine failed", {
      auditRunId,
      error: message,
      stack: error instanceof Error ? error.stack : undefined,
      durationMs: Date.now() - startedAt,
    });
    await persistRefinement(
      auditRunId,
      { context, outcomes: [] },
      "FAILED",
      message,
      options?.scopeAuditResultId
    );
    return {
      auditRunId,
      status: "FAILED",
      findingsInput: context.findings.length,
      findingsVisible: context.findings.filter((finding) => finding.visibleInReport).length,
      findingsHidden: context.findings.filter((finding) => !finding.visibleInReport).length,
    };
  } finally {
    ownWatcher?.stop();
  }
}

/**
 * An explicit rerun of the whole run decides each reviewed finding again: an
 * older reviewer rule can be the source of the stored status and visibility.
 * Each one goes back to what the deterministic rules said about it. The stored
 * verdict stays, and the reviewer rule checks its citation. A duplicate, and a
 * finding that the reviewer never judged, keep their state.
 */
function reopenReviewerDecisions(findings: RefinedFindingState[]) {
  for (const finding of findings) {
    if (finding.reviewerVerdict === null || finding.duplicateOfId) continue;
    if (
      finding.qualityStatus !== "WEAK_EVIDENCE" &&
      finding.qualityStatus !== "CONTRADICTED" &&
      finding.qualityStatus !== "VERIFIED"
    ) {
      continue;
    }
    finding.qualityStatus = deterministicStatus(finding.qualityReasons);
    finding.visibleInReport = finding.qualityStatus === null;
  }
}

/** The status that the evidence rules gave a finding, from its stored reasons. */
function deterministicStatus(reasons: string[]): "CONTRADICTED" | "WEAK_EVIDENCE" | null {
  const evidence = reasons.filter((reason) => reason.startsWith("evidence."));
  // Only this evidence rule marks a finding as weak. Every other one contradicts it.
  if (evidence.some((reason) => reason !== lineContainsSignalRule.id)) return "CONTRADICTED";
  return evidence.length > 0 ? "WEAK_EVIDENCE" : null;
}
