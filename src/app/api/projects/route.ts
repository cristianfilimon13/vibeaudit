import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { acquireProjectLock, type ProjectLockHandle } from "@/lib/queue/project-lock";
import { isPrismaKnownError, uniqueViolationFields } from "@/lib/prisma-errors";
import {
  getAuthSession,
  parseBody,
  parsePagination,
  parseSearch,
  success,
  unauthorized,
  badRequest,
  forbidden,
  paymentRequired,
  serverError,
} from "@/lib/api/helpers";
import { projectCreateSchema } from "@/lib/schemas/project";
import { generateProjectSlug } from "@/lib/slug/project-slug";
import { generateRunSlug } from "@/lib/slug/run-slug";
import { withSlugRetry } from "@/lib/slug/retry";
import { log } from "@/lib/logger";
import { emptySeverityCount, severityOrder } from "@/lib/findings/grade";
import { LAST_COMPLETED_RUN_ARGS, liveGradesForRuns } from "@/lib/findings/live-counts";
import { validateEnv } from "@/lib/env";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { decryptToken } from "@/lib/crypto/token-encryption";
import { listRemoteBranches } from "@/lib/github/repo-manager";
import { enqueueManualClone } from "@/lib/queue/repo-clone-queue";
import { enqueueForPhase } from "@/lib/queue/enqueue-for-phase";
import { createUserOctokit } from "@/lib/github/client";
import {
  checkCandidateGithubAccess,
  githubAccessErrorResponse,
} from "@/lib/github/repo-access";
import { hasAnthropicApiKey } from "@/lib/audit/anthropic-key";
import { type AuditEngine, type KeySource } from "@/lib/audit/backend";
import { isPlatformBilledEngine } from "@/lib/audit/engine-helpers";
import { publicFailureText } from "@/lib/audit/failure-text";
import { gateLaunchSelection, resolveEngineSelection } from "@/lib/audit/launch-gate";
import { COVERAGE_RESULT_SELECT } from "@/lib/audit/run-coverage";
import { allocateRunNumber } from "@/lib/audit/run-number";
import { getActiveDomainCount } from "@/lib/audit/active-domains";
import {
  assertFilesystemRepoAllowed,
  FilesystemDisabledError,
} from "@/lib/audit/tools/path-guard";
import { assertFsSourceBranch, FsBranchNotFoundError } from "@/lib/repo/fs-branches";
import { getCurrentCycleEnd } from "@/lib/usage/enforce";
import { computeModelEstimate } from "@/lib/usage/run-estimate";
import { transitionRun } from "@/lib/audit/run-transitions";
import type { AuditRunFailedPhase, AuditRunStatus } from "@/generated/prisma";

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { searchParams } = request.nextUrl;
    const { page, limit, skip } = parsePagination(searchParams);
    const search = parseSearch(searchParams);

    const where = {
      userId: session.user.id,
      deletedAt: null,
      ...(search && {
        name: { contains: search, mode: "insensitive" as const },
      }),
    };

    const [data, total] = await Promise.all([
      prisma.project.findMany({
        where,
        skip,
        take: limit,
        orderBy: { updatedAt: "desc" },
        include: {
          _count: {
            select: { auditRuns: { where: { deletedAt: null } } },
          },
          auditRuns: {
            where: { deletedAt: null },
            orderBy: { createdAt: "desc" },
            take: 3,
            // No stored grade or effort: a run listed here has no coverage next to it.
            select: {
              id: true,
              slug: true,
              status: true,
              engine: true,
              createdAt: true,
              completedAt: true,
              results: {
                where: { deletedAt: null }, // Live results only
                select: { id: true },
              },
            },
          },
        },
      }),
      prisma.project.count({ where }),
    ]);

    // The project page's run: the latest COMPLETED one on the main branch, even when
    // the three newest runs above did not complete.
    const completedRuns =
      data.length > 0
        ? await prisma.project.findMany({
            where: { id: { in: data.map((p) => p.id) }, userId: session.user.id, deletedAt: null },
            select: {
              id: true,
              // Every branch: tells a project with no grade why it has none.
              _count: {
                select: { auditRuns: { where: { deletedAt: null, status: "COMPLETED" } } },
              },
              auditRuns: {
                ...LAST_COMPLETED_RUN_ARGS,
                select: {
                  completedAt: true,
                  phasePlan: true,
                  results: {
                    where: { deletedAt: null }, // Live results only
                    select: COVERAGE_RESULT_SELECT,
                  },
                },
              },
            },
          })
        : [];
    const completedRunByProject = new Map(
      completedRuns.map((p) => [p.id, p.auditRuns[0] ?? null])
    );
    // Completed runs, but none on the main branch.
    const onlyOffMainProjects = new Set(
      completedRuns
        .filter((p) => p.auditRuns.length === 0 && p._count.auditRuns > 0)
        .map((p) => p.id)
    );

    // The project page's numbers: the live grade over the grade-bearing set
    // (visible, OPEN or RESOLVED, at the reviewer's severity). Counting every
    // live finding at its raw severity made the list disagree with the page.
    const liveByProject = await liveGradesForRuns(completedRunByProject);

    const enriched = data.map((project) => {
      const latestRun = project.auditRuns[0] ?? null;
      const completedRun = completedRunByProject.get(project.id) ?? null;
      const live = liveByProject.get(project.id) ?? null;
      const counts = live?.overall.counts ?? emptySeverityCount();
      return {
        ...project,
        githubRepoId: project.githubRepoId?.toString() ?? null,
        latestRunStatus: latestRun?.status ?? null,
        // Of the run the numbers come from. On a partial run the grade, the effort and
        // the score are null and the counts stay.
        coverage: live?.coverage ?? null,
        overallGrade: live?.overall.grade ?? null,
        overallCleanupEffort: live?.overall.cleanupEffort ?? null,
        lastCompletedAt: completedRun?.completedAt ?? null,
        findingCount: severityOrder.reduce((sum, severity) => sum + counts[severity], 0),
        severityCounts: counts,
        score: live?.overall.score ?? null,
        runsCount: project._count.auditRuns,
        hasOnlyOffMainRuns: onlyOffMainProjects.has(project.id),
      };
    });

    return success({
      data: enriched,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return serverError(error, "GET /api/projects");
  }
}

interface AutoStartContext {
  status: Extract<
    AuditRunStatus,
    "PREPARING_CLONE" | "PREPARING_INDEX" | "PREPARING_PROMPTS"
  >;
  failedPhase: AuditRunFailedPhase;
  engine: AuditEngine;
  /** The OpenRouter model a super-admin picked; null on every other engine. */
  engineModel: string | null;
  keySource: KeySource;
}

function deriveAutoStartContext(
  needsClone: boolean,
  graphEnabled: boolean,
  launch: Pick<AutoStartContext, "engine" | "engineModel" | "keySource">
): AutoStartContext {
  // GitHub repos clone; filesystem repos build their working copy in the same
  // phase, so both start at PREPARING_CLONE.
  if (needsClone) {
    return { status: "PREPARING_CLONE", failedPhase: "CLONE", ...launch };
  }
  if (graphEnabled) {
    return { status: "PREPARING_INDEX", failedPhase: "INDEX", ...launch };
  }
  return { status: "PREPARING_PROMPTS", failedPhase: "PROMPTS", ...launch };
}

export async function POST(request: NextRequest) {
  const initialCloneOwner: { current: ProjectLockHandle | null } = { current: null };
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    // A new project starts the same job chain as a run launch, so both count
    // against one per-user budget: same scope, same window, same limit.
    const rateLimited = await enforceUserRateLimit(session.user.id, "audit-trigger", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_AUDIT_TRIGGER_PER_MIN,
    });
    if (rateLimited) return rateLimited;

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = projectCreateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const env = validateEnv();
    // The cap the request asked for, else the instance default. Undefined means
    // no 30-day cap: the default when DEFAULT_PROJECT_CAP_USD is unset.
    const initialCapUsd = parsed.data.monthlyUsdCap ?? env.DEFAULT_PROJECT_CAP_USD;
    const isGithubPat = parsed.data.repoType === "github_pat";
    const isGithubApp = parsed.data.repoType === "github_app";
    const isRemoteGithub = isGithubPat || isGithubApp;
    const isFilesystem = parsed.data.repoType === "filesystem";
    // A filesystem path stays byte for byte: the folder browser hands out exact
    // paths, a folder name may end in a space, and a trim would point the
    // project at a sibling. The wizard trims a typed path before it posts.
    const repoPathNormalized = isFilesystem
      ? parsed.data.repoPath
      : parsed.data.repoPath.trim();
    const resolvedRepoPath = isFilesystem
      ? await resolveFilesystemRepoPath(repoPathNormalized)
      : repoPathNormalized;
    // The working copy of a git source is a clone of the project's branch: a
    // branch the source lacks would fail the first run in PREPARING_CLONE.
    if (isFilesystem) {
      await assertFsSourceBranch(resolvedRepoPath, parsed.data.branch);
    }
    const wantsByok = parsed.data.useByok === true;
    let projectInstallationId: string | null = null;
    let projectGithubRepoId: bigint | null = null;

    // BYOK gate (must mirror PATCH /api/projects/[id]). There are no plans:
    // any user may create a BYOK project, as long as a key is saved.
    if (wantsByok) {
      const hasKey = await hasAnthropicApiKey(session.user.id);
      if (!hasKey) {
        return badRequest("Add your Anthropic API key before enabling BYOK");
      }
    }

    const duplicate = await prisma.project.findFirst({
      where: {
        userId: session.user.id,
        repoPath: resolvedRepoPath,
        branch: parsed.data.branch,
        deletedAt: null,
      },
      select: { id: true, slug: true, name: true },
    });
    if (duplicate && parsed.data.confirmDuplicate !== true) {
      log.info("[Projects] Duplicate repository detected", {
        userId: session.user.id,
        repoPath: repoPathNormalized,
        branch: parsed.data.branch,
        existingProjectId: duplicate.id,
      });
      return success({
        warning: "duplicate_repo",
        existingProjectId: duplicate.id,
        existingSlug: duplicate.slug,
        existingName: duplicate.name,
      });
    }

    if (isGithubPat) {
      const user = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { githubTokenEncrypted: true },
      });
      if (!user?.githubTokenEncrypted) {
        return badRequest(
          "No GitHub token configured — add one in Settings and retry."
        );
      }

      try {
        const pat = decryptToken(user.githubTokenEncrypted);
        await listRemoteBranches({ url: parsed.data.repoPath, pat });
        // Always re-derive size from GitHub. Client-supplied sizeKb is a UI hint
        // only — trusting it lets a malicious client bypass the 2 GB cap.
        const repo = parseGitHubRepo(parsed.data.repoPath);
        if (repo) {
          const metadata = await createUserOctokit(pat).repos.get(repo);
          const reportedSize = metadata.data.size ?? 0;
          if (reportedSize > 2_097_152) {
            log.warn("[Projects] Repository exceeds hard clone size limit", {
              userId: session.user.id,
              repoPath: parsed.data.repoPath,
              sizeKb: reportedSize,
            });
            return badRequest(
              "Repository exceeds 2 GB limit — too large to clone safely."
            );
          }
        }
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        log.warn("[Projects] Repository reachability check failed", {
          userId: session.user.id,
          repoPath: parsed.data.repoPath,
          error: raw,
        });
        return badRequest(
          "Repository not accessible — check the URL and that your GitHub token has access to this repository."
        );
      }
    }
    if (isGithubApp) {
      if (!parseGitHubRepo(repoPathNormalized)) {
        return badRequest("repo_not_in_installation");
      }

      const installation = await prisma.githubInstallation.findFirst({
        where: {
          id: parsed.data.installationId,
          userId: session.user.id,
          deletedAt: null,
        },
        select: {
          id: true,
          suspendedAt: true,
        },
      });
      if (!installation) return forbidden();
      if (installation.suspendedAt) {
        return badRequest("installation_suspended");
      }

      // GitHub decides, with the user's token and the installation's token.
      // The cached repository list of the installation serves the picker only.
      const access = await checkCandidateGithubAccess({
        userId: session.user.id,
        installationDbId: installation.id,
        repoPath: repoPathNormalized,
        expectedRepoId: parsed.data.githubRepoId,
      });
      if (!access.ok) {
        const { code } = access.failure;
        log.warn("[Projects] Repository access check refused", {
          userId: session.user.id,
          installationId: installation.id,
          repoPath: repoPathNormalized,
          code,
        });
        if (code === "github_access_lost" || code === "github_repo_changed") {
          return badRequest("repo_not_in_installation");
        }
        return githubAccessErrorResponse(access.failure);
      }

      projectInstallationId = installation.id;
      // Auto-start runs on this check: the first run does not check again.
      projectGithubRepoId = access.repoId;
    }

    // Auto-start decision: combines client wish + global kill switch.
    const autoStartActive =
      (parsed.data.autoStartFirstAudit ?? true) && env.AUDIT_AUTO_START_ENABLED;

    // Pre-flight auto-start checks happen BEFORE the create tx so we never persist
    // a Project that immediately needs a banner explaining why it can't run.
    let autoStartCtx: AutoStartContext | null = null;
    // Cost estimate persisted on the first (auto-start) run, mirroring
    // the manual path so the primary first-run experience gets estimate-vs-actual.
    let autoStartEstimate: Awaited<ReturnType<typeof computeModelEstimate>> | null = null;
    if (autoStartActive) {
      // Defer to the deployment's configured engine and the client's default
      // model unless a super-admin picked them in the wizard. Same rule as the
      // manual path (POST /api/projects/[id]/runs): any other user's choice is
      // ignored. Hard-pinning "claude_sdk" forced the first run onto the
      // credit-billed API even on a CLI-configured deploy.
      // The project row does not exist yet: the resolver and the BYOK pre-flight
      // read only `useByok`, and the cap check below runs on the requested cap.
      const candidate = { id: "", useByok: wantsByok };
      const selection = await resolveEngineSelection(candidate, session, {
        engine: parsed.data.engine,
        engineModel: parsed.data.engineModel,
      });
      // The engine cannot run, so the project is not created either.
      if (selection instanceof NextResponse) return selection;
      const { engine, engineModel, keySource } = selection;

      // A BYOK auto-start is a run-trigger path too. The earlier
      // BYOK gate only checked key *presence*; the pre-flight consults the stored
      // *status* so a key marked "invalid" is rejected up front (403) rather than
      // creating a project whose first run immediately fails mid-run (the
      // runner's backstop). No estimate here: assertWithinCap reads the project
      // row, which does not exist yet.
      const refusal = await gateLaunchSelection(candidate, session, selection, {
        byokMissingKeyMessage: "Add your Anthropic API key before enabling BYOK",
      });
      if (refusal) return refusal;

      // Mirror gateLaunchSelection: the cap protects against runaway spend on the
      // instance key (managed Anthropic or OpenRouter). CLI engines (claude_cli,
      // codex_cli) run through the user's local CLI session, not against any
      // billed API key — there's nothing to cap. A project with no cap has
      // nothing to check either.
      const billsAgainstCap =
        isPlatformBilledEngine(engine) &&
        keySource === "managed" &&
        initialCapUsd !== undefined;

      if (billsAgainstCap) {
        // Mirror the manual-run pre-flight formula (projects/[id]/runs/route.ts):
        // the model estimate for the engine and model (OpenRouter has its own
        // pricing) plus run overhead. Auto-start is always the first run (no
        // prior COMPLETED run), so comparative is false and the overhead is just
        // the reviewer budget. domainCount is the live active-domain count, not
        // the fixed DEFAULT_AUDIT_DOMAIN_COUNT (16), so the pre-flight cap check
        // scales with how many domains are active.
        const capEstimate = await computeModelEstimate({
          engine,
          model: engineModel ?? undefined,
          domainCount: await getActiveDomainCount(),
          comparative: false,
        });
        const estimatedCost = new Prisma.Decimal(capEstimate.usdEstimate);
        const requestedCap = new Prisma.Decimal(initialCapUsd);
        // No apiUsage rows exist yet — projected spend === estimatedCost.
        if (estimatedCost.greaterThan(requestedCap)) {
          log.warn("[Projects] Auto-start cap pre-flight failed", {
            userId: session.user.id,
            estimatedCost: estimatedCost.toString(),
            requestedCap: requestedCap.toString(),
          });
          return paymentRequired("CAP_EXCEEDED", {
            currentSpend: 0,
            effectiveCap: Number(requestedCap.toFixed(2)),
            projectedCost: Number(estimatedCost.toFixed(4)),
            projected: Number(estimatedCost.toFixed(4)),
            // The 30-day cycle starts at project creation, not on the 1st of the
            // month. Auto-start is always the first run of a new project
            // (createdAt ≈ now), so the current cycle ends about 30 days out.
            // The canonical helper keeps this in step with
            // getCurrentCycleEnd/assertWithinCap.
            cycleEnd: getCurrentCycleEnd(new Date()).toISOString(),
          });
        }
      }

      autoStartCtx = deriveAutoStartContext(
        isRemoteGithub || isFilesystem,
        env.AUDIT_GRAPH_INDEXING_ENABLED,
        { engine, engineModel, keySource }
      );
      // Auto-start is always run #1 (no prior COMPLETED run), so the model-basis
      // estimate needs no project rows — safe to compute before the transaction.
      autoStartEstimate = await computeModelEstimate({
        engine,
        model: engineModel ?? undefined,
        comparative: false,
      });
    }

    // Project + auto-start run slugs are generated inside the tx; the
    // whole tx is retried on a slug unique-constraint race (helpers recompute a
    // fresh candidate each pass).
    const { project, runId, runSlug } = await withSlugRetry(async () => {
      try {
        return await prisma.$transaction(async (tx) => {
          const slug = await generateProjectSlug(parsed.data.name, {
            userId: session.user.id,
            client: tx,
          });
          const created = await tx.project.create({
            data: {
              name: parsed.data.name,
              slug,
              repoPath: resolvedRepoPath,
              repoType: parsed.data.repoType,
              branch: parsed.data.branch,
              description: parsed.data.description,
              useByok: wantsByok,
              autoStartFirstAudit: autoStartActive,
              userId: session.user.id,
              repoStatus: isRemoteGithub ? "PENDING" : "READY",
              installationId: projectInstallationId,
              githubRepoId: projectGithubRepoId,
              monthlyUsdCap:
                initialCapUsd === undefined
                  ? null
                  : new Prisma.Decimal(initialCapUsd),
            },
          });

          if (isRemoteGithub && !autoStartCtx) {
            // Reserve the new checkout before the insert becomes visible. A busy
            // owner aborts this transaction instead of leaving an unqueued project.
            initialCloneOwner.current = await acquireProjectLock(created.id);
            if (!initialCloneOwner.current.held) throw new Error("Project checkout is busy");
          }

          let createdRunId: string | null = null;
          let createdRunSlug: string | null = null;
          if (autoStartCtx) {
            const runSlug = await generateRunSlug({
              projectId: created.id,
              createdAt: new Date(),
              client: tx,
            });
            const runNumber = await allocateRunNumber(created.id, tx);
            // Mirror the manual path's estimate persistence. codex_cli
            // carries no $ (no OpenAI pricing) but keeps token/basis fields.
            const persistDollarEstimate = autoStartCtx.engine !== "codex_cli";
            const run = await tx.auditRun.create({
              data: {
                projectId: created.id,
                slug: runSlug,
                runNumber,
                status: autoStartCtx.status,
                triggeredBy: "auto_first_run",
                engine: autoStartCtx.engine,
                engineModel: autoStartCtx.engineModel,
                keySource: autoStartCtx.keySource,
                branch: parsed.data.branch,
                estimatedCostUsd:
                  persistDollarEstimate && autoStartEstimate
                    ? autoStartEstimate.usdEstimate
                    : null,
                estimatedCostLowUsd:
                  persistDollarEstimate && autoStartEstimate
                    ? autoStartEstimate.usdLow
                    : null,
                estimatedCostHighUsd:
                  persistDollarEstimate && autoStartEstimate
                    ? autoStartEstimate.usdHigh
                    : null,
                estimatedTokens: autoStartEstimate?.estimatedTokens ?? null,
                estimateBasis: autoStartEstimate?.basis ?? null,
              },
              select: { id: true, slug: true },
            });
            createdRunId = run.id;
            createdRunSlug = run.slug;
          }

          return { project: created, runId: createdRunId, runSlug: createdRunSlug };
        });
      } catch (error) {
        // A commit failure or slug retry must release this attempt's owner.
        await initialCloneOwner.current?.release();
        initialCloneOwner.current = null;
        throw error;
      }
    });

    if (autoStartCtx && runId) {
      try {
        await enqueueForPhase(
          autoStartCtx.status,
          project.id,
          runId,
          request.headers.get("x-request-id") ?? undefined
        );
        log.info("[Projects] Auto-start enqueued", {
          userId: session.user.id,
          projectId: project.id,
          runId,
          phase: autoStartCtx.status,
        });
      } catch (enqueueError) {
        log.error("[Projects] Failed to enqueue auto-start job", {
          userId: session.user.id,
          projectId: project.id,
          runId,
          phase: autoStartCtx.status,
        });
        // Tx already committed: AuditRun exists. Mark it FAILED with the failed
        // phase so the user (or watchdog) can recover from a real run row.
        // Route through transitionRun (not a bare update) so every status
        // mutation goes through the transition guard — mirrors the runs route.
        const rolledBack = await transitionRun(runId, "FAILED", { worker: "ProjectsRoute" }, {
          failedPhase: autoStartCtx.failedPhase,
          errorMessage: publicFailureText(enqueueError, { phase: "launch", runId, projectId: project.id }),
          completedAt: new Date(),
        });
        if (!rolledBack) {
          // Lost a race marking the freshly-created run FAILED: it stays active
          // with no job enqueued. The watchdog recovers it; surface the no-op so
          // it isn't silent.
          log.warn("[Projects] Auto-start enqueue-failure rollback no-op; run left non-FAILED", {
            userId: session.user.id,
            projectId: project.id,
            runId,
            target: "FAILED",
          });
        }
        return serverError(enqueueError, "POST /api/projects (enqueue auto-start)");
      }
    } else if (isRemoteGithub) {
      const owner = initialCloneOwner.current;
      if (!owner?.held) throw new Error("Project checkout ownership is required");
      // Settings may change branch or updatedAt after commit. Neither replaces
      // this pending source, and neither may hide an enqueue failure.
      const where = {
        id: project.id,
        userId: session.user.id,
        deletedAt: null,
        repoType: project.repoType,
        repoPath: project.repoPath,
        installationId: project.installationId,
        githubRepoId: project.githubRepoId,
        disconnectedAt: null,
        repoStatus: "PENDING" as const,
        repoCloneError: null,
      };
      try {
        await enqueueManualClone(project.id);
        log.info("[Projects] Clone job enqueued (no auto-start)", {
          userId: session.user.id,
          projectId: project.id,
        });
      } catch (enqueueError) {
        // Ownership has been continuous since before commit: a manual clone
        // cannot have replaced this attempt. Keep the source and deletion guards.
        await owner.db.project.updateMany({
          where,
          data: {
            repoStatus: "FAILED",
            repoCloneError: publicFailureText(enqueueError, { phase: "clone", projectId: project.id }),
          },
        });
        return serverError(enqueueError, "POST /api/projects (enqueue clone)");
      }
    }

    log.info("[Projects] Created", {
      action: "create",
      entity: "project",
      userId: session.user.id,
      projectId: project.id,
      repoType: project.repoType,
      runId,
    });

    return success(
      {
        ...project,
        githubRepoId: project.githubRepoId?.toString() ?? null,
        runId,
        runSlug,
      },
      201
    );
  } catch (error) {
    if (error instanceof FilesystemDisabledError) {
      return badRequest("filesystem_disabled");
    }
    if (error instanceof Error && error.message === "invalid_filesystem_repo_path") {
      return badRequest("invalid_filesystem_repo_path");
    }
    if (error instanceof FsBranchNotFoundError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    }
    if (isPrismaKnownError(error, "P2002")) {
      const fields = uniqueViolationFields(error);
      if (fields.includes("name")) {
        return badRequest("A project with this name already exists");
      }
      // slug races are retried internally (withSlugRetry); reaching here means the
      // bound was exhausted — surface it as the name conflict it ultimately is.
      if (fields.includes("slug")) {
        return badRequest("A project with this name already exists");
      }
      return badRequest("A project with these details already exists");
    }
    return serverError(error, "POST /api/projects");
  } finally {
    await initialCloneOwner.current?.release();
  }
}

async function resolveFilesystemRepoPath(repoPath: string): Promise<string> {
  try {
    return await assertFilesystemRepoAllowed(repoPath);
  } catch (error) {
    if (error instanceof FilesystemDisabledError) {
      throw error;
    }

    throw new Error("invalid_filesystem_repo_path", { cause: error });
  }
}

function parseGitHubRepo(repoUrl: string) {
  try {
    const url = new URL(repoUrl);
    if (url.hostname !== "github.com") return null;
    const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
    if (!owner || !rawRepo) return null;
    return { owner, repo: rawRepo.replace(/\.git$/, "") };
  } catch {
    return null;
  }
}
