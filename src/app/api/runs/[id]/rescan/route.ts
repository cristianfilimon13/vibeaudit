import { NextRequest } from "next/server";
import { FindingStatus, type Prisma } from "@/generated/prisma";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  isJsonContentType,
  success,
  unauthorized,
  notFound,
  badRequest,
  forbidden,
  conflict,
  serviceUnavailable,
  serverError,
} from "@/lib/api/helpers";
import { rescanRequestSchema } from "@/lib/schemas/finding";
import { rescanFindings } from "@/lib/audit/rescan";
import { getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { applyVerificationResults } from "@/lib/findings/bulk-actions";
import {
  checkByokKeyPreflight,
  resolveClaudeKeyForRun,
} from "@/lib/audit/anthropic-key";
import { normalizeAuditEngine, resolveAuditBackend } from "@/lib/audit/backend";
import {
  isAnthropicKeyEngine,
  isOpenRouterEngine,
  isPlatformBilledEngine,
  type AuditEngine,
} from "@/lib/audit/engine-helpers";
import { capExceededResponse } from "@/lib/audit/launch-gate";
import { getQualityModel } from "@/lib/audit/models";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { computeOpenRouterCost } from "@/lib/audit/openrouter-pricing";
import { RESCAN_BATCH_SIZE, rescanCallCount } from "@/lib/audit/rescan-batches";
import { CloneRebuildError } from "@/lib/github/ensure-safe-clone";
import { fetchLatestForProject } from "@/lib/github/fetch-project";
import {
  checkProjectGithubAccess,
  githubAccessErrorResponse,
} from "@/lib/github/repo-access";
import {
  CloneMissingError,
  MissingPatError,
  RemoteBranchNotFoundError,
  SourceDisconnectedError,
} from "@/lib/github/errors";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import {
  FsWorkingCopyError,
  isGitWorkingCopy,
  materializeFsWorkingCopy,
} from "@/lib/repo/fs-working-copy";
import { isGithubRepoType } from "@/lib/schemas/project";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { AuditOneLockUnreadableError } from "@/lib/audit/audit-one-lock";
import {
  acquireRecheckLock,
  RecheckLockLostError,
  releaseRecheckLock,
  startRecheckLockRenewal,
} from "@/lib/audit/recheck-lock";
import { branchOfRun, missingBranchMessage } from "@/lib/audit/run-branch";
import { readProjectActivity } from "@/lib/audit/project-activity";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { assertWithinCap, estimateRecheckCost } from "@/lib/usage/enforce";
import { P90_TOKENS } from "@/lib/usage/pricing";
import { raceAbort } from "@/lib/race-abort";
import type { FindingForRescan } from "@/lib/audit/rescan";

type RouteContext = { params: Promise<{ id: string }> };

// Ceiling on the implicit (no-body) all-resolved re-check. Over this,
// the route refuses and asks for explicit findingIds instead of silently
// truncating — preserving the "never silently drop findings" promise.
const MANUAL_RECHECK_IMPLICIT_MAX = 200;

// A git source is re-checked at the last commit of its branch. A fix
// the user has not committed yet comes back STILL_PRESENT; this tells them why.
function gitSourceNotice(branch: string): string {
  return `The source is a git repository, so the re-check read the last commit on branch "${branch}". Uncommitted changes are not included: commit your fix, then re-check.`;
}

function branchGone(branch: string, projectBranch: string) {
  return badRequest(missingBranchMessage(branch, projectBranch), { code: "branch_not_found" });
}

const SOURCE_DISCONNECTED_MESSAGES: Record<SourceDisconnectedError["reason"], string> = {
  source_disconnected:
    "The GitHub source of this project is disconnected. Reconnect it, then re-check.",
  installation_suspended:
    "The GitHub App installation is suspended. Unsuspend it on GitHub, then re-check.",
  installation_not_owned:
    "This project used another user's GitHub App installation. Change its source, then re-check.",
  github_repo_changed:
    "The repository at this GitHub path is not the one this project was created with. Change its source, then re-check.",
  github_access_lost:
    "GitHub says the GitHub App can no longer read this repository. Check its access on GitHub, then re-check.",
};

// Fixed messages: git's own error can hold the remote URL, and it stays in the log.
function sourceFetchFailure(error: unknown, branch: string, projectBranch: string) {
  if (error instanceof RemoteBranchNotFoundError) return branchGone(branch, projectBranch);
  if (error instanceof SourceDisconnectedError) {
    return conflict(SOURCE_DISCONNECTED_MESSAGES[error.reason], { code: error.reason });
  }
  if (error instanceof MissingPatError) {
    return badRequest("No GitHub token configured. Add one in Settings, then re-check.", {
      code: "github_token_missing",
    });
  }
  if (error instanceof CloneMissingError) {
    return badRequest(
      "The code of this project is no longer on the server. Run an audit to clone it again, then re-check.",
      { code: "clone_missing" }
    );
  }
  if (error instanceof CloneRebuildError) {
    return serviceUnavailable(error.message, { code: error.code });
  }
  return badRequest(
    `Couldn't fetch branch "${branch}" from GitHub, so nothing was re-checked. Make sure VibeAudit can read the repository, then try again.`,
    { code: "source_fetch_failed" }
  );
}

/**
 * The pre-flight cost of a re-check on the instance key. An OpenRouter re-check
 * runs at the run's model (the default OpenRouter model when the run names none),
 * so it is priced at OpenRouter prices. An Anthropic re-check runs at the quality
 * model, priced from the table.
 */
async function estimateRecheckSpend(
  engine: AuditEngine,
  engineModel: string | null,
  findingCount: number
): Promise<Prisma.Decimal> {
  if (isOpenRouterEngine(engine)) {
    const calls = rescanCallCount(findingCount);
    const { input, output } = P90_TOKENS.RECONCILE_RESCAN_PER_BATCH;
    return computeOpenRouterCost(
      engineModel ?? defaultOpenRouterModelId(),
      input * calls,
      output * calls
    );
  }
  return estimateRecheckCost({ findingCount, model: getQualityModel() });
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    // Manual re-check is LLM-billed work — rate-limit it (separate,
    // tighter budget than the audit-trigger path) before any heavy lifting.
    const rateLimited = await enforceUserRateLimit(
      session.user.id,
      "manual-recheck",
      {
        windowMs: 60_000,
        maxRequests: validateEnv().RATE_LIMIT_RECHECK_PER_MIN,
      }
    );
    if (rateLimited) return rateLimited;

    const { id } = await context.params;

    // The body is optional: an empty body needs no Content-Type. A body must be
    // JSON by the exact rule of parseBody().
    let body: { findingIds?: string[] } = {};
    try {
      const text = await request.text();
      if (text) {
        if (!isJsonContentType(request.headers.get("content-type"))) {
          return badRequest("Content-Type must be application/json");
        }
        body = rescanRequestSchema.parse(JSON.parse(text));
      }
    } catch {
      return badRequest("Invalid request body");
    }

    // Fetch run with project ownership check
    const run = await prisma.auditRun.findFirst({
      where: {
        id,
        project: { userId: session.user.id, deletedAt: null },
        deletedAt: null,
      },
      include: {
        project: {
          select: {
            id: true,
            userId: true,
            useByok: true,
            repoType: true,
            repoPath: true,
            branch: true,
            name: true,
          },
        },
      },
    });

    if (!run) return notFound("Audit run");

    if (run.status !== "COMPLETED") {
      return badRequest("Can only rescan findings on completed runs");
    }

    // BYOK pre-flight: reject an invalid key up front with a
    // 403 instead of letting resolveClaudeKeyForRun throw mid-rescan (which
    // would surface as a generic 500). CLI / managed runs need no key check.
    // Gate on the SAME immutable decision the resolver makes — the
    // run's keySource, not the mutable project.useByok. Otherwise a BYOK run
    // whose project later toggled off would skip the preflight and 500, while a
    // managed run with a stale-invalid user key would be falsely rejected.
    const willResolveByok =
      run.keySource === "byok" ||
      (run.keySource == null && run.project.useByok);
    // The re-check routes like the audit: on the run's engine. A run from before
    // the engine was recorded runs on the deployment's engine. The key and cap
    // decisions below read this engine, so a legacy BYOK run gets the same key
    // check and payer as a recorded one. A BYOK re-check needs no instance key.
    const engine =
      normalizeAuditEngine(run.engine) ??
      (await resolveAuditBackend(undefined, { allowMissingApiKey: willResolveByok })).engine;
    if (willResolveByok && isAnthropicKeyEngine(engine)) {
      const keyCheck = await checkByokKeyPreflight(session.user.id);
      if (!keyCheck.ok) {
        if (keyCheck.reason === "invalid") {
          return forbidden(
            "Your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations."
          );
        }
        return badRequest(
          "Add your Anthropic API key before re-checking this BYOK project."
        );
      }
    }

    // Batch verification checks resolved findings. Explicit finding IDs support
    // one-off checks from a finding row, even before the user marks it resolved.
    // Deduplicate to prevent redundant DB/LLM work from duplicate IDs in the request.
    const explicitFindingIds = body.findingIds
      ? [...new Set(body.findingIds)]
      : undefined;
    const reportLevel = !explicitFindingIds;
    const findingWhere = explicitFindingIds
      ? {
          id: { in: explicitFindingIds },
          status: { in: [FindingStatus.OPEN, FindingStatus.RESOLVED] },
          deletedAt: null, // Never rescan soft-deleted findings
          auditResult: { auditRunId: id },
        }
      : {
          status: FindingStatus.RESOLVED,
          visibleInReport: true,
          deletedAt: null, // Never rescan soft-deleted findings
          auditResult: { auditRunId: id },
        };

    const findings = await prisma.finding.findMany({
      where: findingWhere,
      select: {
        id: true,
        title: true,
        description: true,
        filePath: true,
        lineNumber: true,
        codeSnippet: true,
        suggestion: true,
        severity: true,
        findingRef: true,
        sourceMetadata: true,
        status: true,
      },
      orderBy: [{ severity: "asc" }, { createdAt: "desc" }],
      ...(explicitFindingIds ? { take: explicitFindingIds.length } : {}),
    });

    if (findings.length === 0) {
      return badRequest("No findings to verify");
    }

    // Backpressure on the implicit all-resolved path. We refuse loudly
    // rather than truncate (budgetUsd:0 keeps the "never silently drop" promise) —
    // the user can re-check in explicit batches of ≤100 via findingIds.
    if (reportLevel && findings.length > MANUAL_RECHECK_IMPLICIT_MAX) {
      return badRequest(
        `This report has ${findings.length} resolved findings to re-check — over the ${MANUAL_RECHECK_IMPLICIT_MAX} limit for a single bulk re-check. Re-check in smaller batches by passing explicit findingIds (max 100 per request).`
      );
    }

    // The rescan sends one model call per batch and stops at the call cap. A
    // re-check over the cap is refused before any work, so no requested finding
    // is left without a verdict.
    const maxCalls = validateEnv().AUDIT_RECONCILE_RESCAN_MAX_CALLS;
    if (rescanCallCount(findings.length) > maxCalls) {
      const maxFindings = maxCalls * RESCAN_BATCH_SIZE;
      return badRequest(
        `This re-check covers ${findings.length} findings, over the limit of ${maxFindings} findings for one re-check on this server. Re-check in smaller batches by passing explicit findingIds.`,
        { code: "recheck_call_cap" }
      );
    }

    const findingsForRescan: FindingForRescan[] = findings.map((f) => ({
      id: f.id,
      title: f.title,
      description: f.description,
      filePath: f.filePath,
      lineNumber: f.lineNumber,
      codeSnippet: f.codeSnippet,
      suggestion: f.suggestion,
      severity: f.severity,
      findingRef: f.findingRef,
    }));

    // The re-check runs on the key the run was launched on. The payer comes from
    // the run's immutable keySource, not the mutable project.useByok: a BYOK run
    // re-checks on the user's own key (recorded as $0 platform spend) even if BYOK
    // was toggled off since, and a managed run stays on the instance key. The BYOK
    // pre-flight above remains a live usability probe. CLI engines need no key.
    const keyConfig = isAnthropicKeyEngine(engine)
      ? await resolveClaudeKeyForRun(run)
      : { source: "managed" as const };

    // A re-check on the instance key must fit the project's 30-day cap before the
    // first model call. The estimate covers every requested finding, priced at the
    // model the re-check runs on.
    if (isPlatformBilledEngine(engine) && keyConfig.source === "managed") {
      const estimatedCost = await estimateRecheckSpend(
        engine,
        run.engineModel,
        findingsForRescan.length
      );
      const capCheck = await assertWithinCap({ projectId: run.project.id, estimatedCost });
      if (!capCheck.ok) {
        log.warn("[Rescan] Refused over the project cap", {
          runId: id,
          projectId: run.project.id,
          engine,
          findingCount: findingsForRescan.length,
          estimatedCost: estimatedCost.toString(),
          projected: capCheck.projected.toString(),
          effectiveCap: capCheck.effectiveCap.toString(),
        });
        return capExceededResponse(capCheck, estimatedCost);
      }
    }

    // Per-run idempotency lock around the actual LLM spend. A second
    // concurrent re-check (double-click / retry) gets 409 instead of duplicating
    // the spend. Acquired here — after all early-return validations — so a
    // rejected request never holds the lock. Released in finally.
    const lease = await acquireRecheckLock(id);
    if (lease === null) {
      return conflict("A re-check for this run is already in progress.");
    }

    // The fetch and the check can outlive one TTL: the lock is renewed while they
    // run. A lost lock stops the re-check before it changes a finding.
    const renewal = startRecheckLockRenewal(id, lease);
    let checkout: Awaited<ReturnType<typeof acquireProjectLock>> | undefined;
    try {
      checkout = await acquireProjectLock(run.project.id);
      if (!checkout.held) return conflict("audit_in_progress");
      const signal = AbortSignal.any([renewal.signal, checkout.signal]);
      signal.throwIfAborted();
      // The code is brought up to date first: the user re-checks after fixing the
      // code, and old code would report every fix as still present. A GitHub
      // clone is fetched; a filesystem working copy is refreshed from
      // its source. Both run under the lock, so a rejected duplicate never swaps
      // the code under the re-check that holds it.
      const branch = branchOfRun(run, run.project);
      let localPath: string;
      let notice: string | undefined;
      const github = isGithubRepoType(run.project.repoType);
      if (github && lease.expiresAt === null) {
        return serviceUnavailable(
          "Couldn't lock this run for a re-check, so nothing was re-checked. Try again in a moment.",
          { code: "recheck_lock_unavailable" }
        );
      }
      // The project lock is free between workers. A run still owns its
      // branch throughout those gaps, including a wait for checklist approval.
      if (await readProjectActivity(run.project.id, { userId: session.user.id })) {
        return conflict("An audit of this project is in progress. Re-check when it ends.");
      }
      if (github) {
        // The re-check sends the code to the model, so it reads the repository for
        // the user: a GitHub App project must pass the access check first. The
        // check can wait on Redis for the installation token, so the wait stops
        // when the lock is lost.
        const access = await raceAbort(
          checkProjectGithubAccess(run.project.id),
          signal
        );
        if (!access.ok) return githubAccessErrorResponse(access.failure);
        try {
          await fetchLatestForProject(run.project, branch, { auditRunId: id }, signal);
        } catch (error) {
          signal.throwIfAborted();
          log.error("[Rescan] Source fetch failed", {
            runId: id,
            projectId: run.project.id,
            branch,
            error: error instanceof Error ? error.message : String(error),
          });
          return sourceFetchFailure(error, branch, run.project.branch);
        }
        localPath = resolveLocalPath(run.project);
      } else {
        try {
          localPath = await materializeFsWorkingCopy({
            projectId: run.project.id,
            sourcePath: run.project.repoPath,
            branch,
          }, { signal });
        } catch (error) {
          if (error instanceof FsWorkingCopyError && error.code === "branch_not_found") {
            return branchGone(branch, run.project.branch);
          }
          throw error;
        }
        if (await isGitWorkingCopy(localPath)) notice = gitSourceNotice(branch);
      }
      await renewal.assertHeld();
      signal.throwIfAborted();
      const check = rescanFindings(findingsForRescan, localPath, {
        engine,
        model: run.engineModel ?? undefined,
        keyConfig: { keySource: keyConfig.source, apiKey: keyConfig.apiKey },
        // Manual re-check is a deliberate, user-initiated action that must verify
        // every requested finding. rescanFindings has a default rescan budget, so
        // disable the cap here (budgetUsd:0): the route must never silently drop
        // findings over the reconcile budget.
        // The reconcile path keeps its cap; only this manual path opts out.
        budgetUsd: 0,
        signal,
        graphDbPath: getGraphStoreDbPath(run.project.id),
        usage: {
          userId: session.user.id,
          projectId: run.project.id,
          auditRunId: id,
          trigger: "manual_recheck",
        },
      });
      // The check can wait on Redis, which a lost lock often means is away.
      const { results, droppedDueToCallCap } = await raceAbort(check, signal).catch((error) => {
        // The HTTP request can end before the child stops. Keep the checkout
        // reserved until the underlying check (including CLI cleanup) settles.
        if (signal.aborted && checkout) {
          const owner = checkout;
          checkout = undefined;
          void check.then(() => owner.release(), () => owner.release()).catch((cause) => {
            log.error("[Rescan] Failed to release checkout", { runId: id, error: String(cause) });
          });
        }
        throw error;
      });

      // The call-cap refusal above keeps every request inside the cap. If the
      // rescan still stopped at it, the findings it never sent get no verdict:
      // a missing verdict would read as "still present".
      const checkedIds = new Set(results.map((r) => r.findingId));
      const findingsChecked =
        droppedDueToCallCap > 0 ? findings.filter((f) => checkedIds.has(f.id)) : findings;
      if (droppedDueToCallCap > 0) {
        log.warn("[Rescan] Stopped at the rescan call cap", {
          runId: id,
          findingCount: findings.length,
          droppedDueToCallCap,
        });
      }

      await renewal.assertHeld();
      signal.throwIfAborted();
      // Each verdict lands only while its finding holds the status read above:
      // a mark the user sets during the check is not overwritten.
      const applied = await applyVerificationResults({
        runId: id,
        findings: findingsChecked.map((f) => ({
          id: f.id,
          sourceMetadata: f.sourceMetadata,
          expectedStatus: f.status,
        })),
        results,
        expectedStatus: reportLevel ? FindingStatus.RESOLVED : undefined,
        trigger: "manual_recheck",
        signal,
      });

      log.info("[Rescan] Verification applied", {
        action: "rescan",
        entity: "findings",
        userId: session.user.id,
        runId: id,
        projectName: run.project.name,
        totalFindings: findings.length,
        verified: applied.verified,
        regressed: applied.regressed,
        partial: applied.partial,
        skipped: applied.skipped,
        failed: applied.failed,
      });

      return success({
        checked: applied.checked,
        verified: applied.verified,
        regressed: applied.regressed,
        partial: applied.partial,
        skipped: applied.skipped,
        failed: applied.failed,
        results: results.map((r) => ({
          findingId: r.findingId,
          verdict: r.verdict,
          confidence: r.confidence,
          reasoning: r.reasoning,
          evidence: r.evidence,
          failed: r.failed === true,
        })),
        summary: applied.summary,
        ...(notice ? { notice } : {}),
      });
    } finally {
      renewal.stop();
      try {
        await checkout?.release();
      } finally {
        await releaseRecheckLock(id, lease.token);
      }
    }
  } catch (error) {
    if (error instanceof FsWorkingCopyError) {
      log.warn("[Rescan] Working copy failed", { error: error.message });
      return badRequest(error.publicMessage, { code: error.code });
    }
    if (error instanceof RecheckLockLostError) {
      log.warn("[Rescan] Lock lost", { error: error.message });
      return conflict(
        "The re-check lost its lock before it finished, so no finding was changed. Try again.",
        { code: "recheck_lock_lost" }
      );
    }
    if (error instanceof AuditOneLockUnreadableError) {
      log.error("[Rescan] Audit state unknown", {
        error: error.message,
        cause: error.cause instanceof Error ? error.cause.message : String(error.cause),
      });
      return serviceUnavailable(
        "Couldn't check whether an audit of this project is running, so nothing was re-checked. Try again in a moment.",
        { code: "audit_state_unknown" }
      );
    }
    const msg = error instanceof Error ? error.message : "Unknown error";
    log.error("[Rescan] Failed", { error: msg, stack: error instanceof Error ? error.stack : undefined });
    return serverError(error, "POST /api/runs/[id]/rescan");
  }
}
