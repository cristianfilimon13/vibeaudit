import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  notFound,
  badRequest,
  serverError,
  prismaErrorResponse,
} from "@/lib/api/helpers";
import { isGithubRepoType, projectUpdateSchema } from "@/lib/schemas/project";
import { generateProjectSlug } from "@/lib/slug/project-slug";
import { withSlugRetry } from "@/lib/slug/retry";
import { log } from "@/lib/logger";
import { Prisma, type AuditDomain } from "@/generated/prisma";
import type { LiveGrade } from "@/lib/findings/live-grade";
import { LAST_COMPLETED_RUN_ARGS, liveGradesForRuns } from "@/lib/findings/live-counts";
import { validateEnv } from "@/lib/env";
import {
  computeEffectiveCap,
  estimateJobCost,
  getCurrentCycleStart,
} from "@/lib/usage/enforce";
import { getActiveDomains, getActiveDomainCount } from "@/lib/audit/active-domains";
import { getAuditBackendStatus } from "@/lib/audit/backend";
import type { DomainOutcome, RunCoverage } from "@/lib/audit/coverage-message";
import {
  COVERAGE_RESULT_SELECT,
  isEvaluatedResult,
  newestResultPerDomain,
  type CoverageResult,
} from "@/lib/audit/run-coverage";
import { readAuditOneLock } from "@/lib/audit/audit-one-lock";
import {
  findBranchBaselines,
  findComparativeBaseline,
  projectHasBranches,
} from "@/lib/audit/run-baseline";
import { removeQueuedJobsForRun } from "@/lib/queue/run-jobs";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";
import { hasAnthropicApiKey } from "@/lib/audit/anthropic-key";
import { assertFsSourceBranch, FsBranchNotFoundError } from "@/lib/repo/fs-branches";
import {
  assertFilesystemRepoAllowed,
  FilesystemDisabledError,
} from "@/lib/audit/tools/path-guard";
import { effectiveDisconnectReason } from "@/lib/github/project-disconnect";
import { getGithubAccountState } from "@/lib/github/user-token";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id, userId: session.user.id, deletedAt: null },
      include: {
        auditRuns: {
          where: { deletedAt: null },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            slug: true,
            runNumber: true,
            status: true,
            engine: true,
            engineModel: true,
            phasePlan: true,
            branch: true,
            headSha: true,
            offMain: true,
            createdAt: true,
            completedAt: true,
          },
        },
        _count: {
          select: {
            auditRuns: { where: { deletedAt: null } },
          },
        },
      },
    });

    if (!project) return notFound("Project");

    // A single-domain re-audit keeps the run COMPLETED, so the run status cannot
    // show it. The page polls while this is set and badges the domain. Read it
    // before the report queries: a re-audit that ends while they run then still
    // shows here, and the page polls once more for the new result. A read only:
    // a failed re-audit stays in the lock for the domain page to report.
    const auditOne = await readAuditOneLock(id);

    // Score evolution: the live score of each completed run on the main branch, the
    // mean of its live domain scores, the formula of the hero's `liveGrade.score`. It
    // reads the grade-bearing findings, never the stored grade columns: the current
    // runner writes `AuditResult.grade: null`, and `overallGradeRefined` can hold a
    // refined grade after a FAILED refinement.
    const trendRuns = new Map(
      project.auditRuns
        .filter((run) => run.status === "COMPLETED" && !run.offMain)
        .map((run) => [run.id, { phasePlan: run.phasePlan, results: [] as CoverageResult[] }])
    );
    if (trendRuns.size > 0) {
      const trendResults = await prisma.auditResult.findMany({
        where: { auditRunId: { in: [...trendRuns.keys()] }, deletedAt: null },
        select: { ...COVERAGE_RESULT_SELECT, auditRunId: true },
      });
      for (const result of trendResults) trendRuns.get(result.auditRunId)?.results.push(result);
    }
    const trendGrades = await liveGradesForRuns(trendRuns);
    const auditRuns = project.auditRuns.map((run) => {
      // The plan is read for the coverage only; it is not part of the response.
      const { phasePlan: _phasePlan, ...fields } = run;
      void _phasePlan;
      const trend = trendGrades.get(run.id);
      return {
        ...fields,
        trendScore: trend?.overall.score ?? null,
        // Tells the gap of a partial run from a run the trend does not count
        // (still active, failed, or off the main branch).
        partial: trend ? !trend.coverage.complete : false,
      };
    });

    // The run the projects list and the sidebar show too.
    const latestCompletedRun = await prisma.auditRun.findFirst({
      where: { projectId: id, ...LAST_COMPLETED_RUN_ARGS.where },
      orderBy: LAST_COMPLETED_RUN_ARGS.orderBy,
      select: {
        id: true,
        phasePlan: true,
        results: {
          where: { deletedAt: null }, // Live results only
          // Grade/score/effort/counts are all derived live from the active
          // findings below. The stored grade only says if the domain was audited.
          select: { ...COVERAGE_RESULT_SELECT, summary: true },
        },
      },
    });

    // The baseline of the next run on the main branch, and of one on each other
    // branch. After a change of the main branch it can be an older run, or none.
    const comparativeBaseline = await findComparativeBaseline(project, project.branch);
    const branchBaselines = await findBranchBaselines(project);

    // Fetch prompt config status per domain
    const promptConfigs = await prisma.projectPromptConfig.findMany({
      where: { projectId: id },
      select: {
        auditPrompt: { select: { domain: true } },
        userContent: true,
        adaptedContent: true,
        updatedAt: true,
      },
    });
    const promptStatusByDomain = new Map(
      promptConfigs.map((c) => [
        c.auditPrompt.domain,
        {
          hasImported: c.userContent !== null,
          hasGenerated: c.adaptedContent !== null,
          promptUpdatedAt: c.updatedAt,
        },
      ])
    );

    // Not a full enumeration of the AuditDomain type: that would
    // also list domains whose prompt is `active: false`. getActiveDomains() is
    // the live, data-driven set.
    const activeDomains = await getActiveDomains();
    const emptySeverity = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };

    // `outcome` is null for a domain the run did not include.
    let latestScores: Array<{
      domain: string;
      outcome: DomainOutcome | null;
      score: number | null;
      grade: string | null;
      cleanupEffort: string | null;
      summary: string | null;
      findingsCount: number;
      severityCounts: typeof emptySeverity;
    }>;

    // Per-domain grade/score/effort + the overall badge are derived
    // live from the grade-bearing set (visible + OPEN/RESOLVED), so they reflect
    // verified fixes. The frozen `*Refined` fields are reserved for compare-run.
    // A partial run has no overall grade, score or effort.
    let liveGradeBundle: LiveGrade | null = null;
    let coverage: RunCoverage | null = null;

    const domainWithoutResult = (domain: AuditDomain, outcome: "MISSING" | null) => {
      const ps = promptStatusByDomain.get(domain);
      return {
        domain,
        outcome,
        score: null,
        grade: null,
        cleanupEffort: null,
        summary: null,
        findingsCount: 0,
        severityCounts: { ...emptySeverity },
        hasImported: ps?.hasImported ?? false,
        hasGenerated: ps?.hasGenerated ?? false,
        promptUpdatedAt: ps?.promptUpdatedAt ?? null,
      };
    };

    if (latestCompletedRun) {
      // The same counter as the projects list and the sidebar, so all three show
      // the same numbers. It aggregates in the database: no run is too large.
      const live = (await liveGradesForRuns(new Map([[latestCompletedRun.id, latestCompletedRun]]))).get(
        latestCompletedRun.id
      )!;
      liveGradeBundle = live;
      coverage = live.coverage;
      const results = newestResultPerDomain(latestCompletedRun.results);

      const runScores = results.map((r) => {
        const domainGrade = live.domains[r.id];
        const evaluated = isEvaluatedResult(r);
        const ps = promptStatusByDomain.get(r.auditPrompt.domain);
        return {
          domain: r.auditPrompt.domain,
          outcome: evaluated ? ("EVALUATED" as const) : ("FAILED" as const),
          score: domainGrade.score,
          grade: domainGrade.grade,
          cleanupEffort: domainGrade.cleanupEffort,
          // The summary of an earlier audit does not describe one that failed.
          summary: evaluated ? r.summary : null,
          // Count the active set so it matches the live
          // severity breakdown below (not the all-status `_count.findings`).
          findingsCount: Object.values(domainGrade.counts).reduce((sum, count) => sum + count, 0),
          severityCounts: { ...domainGrade.counts },
          hasImported: ps?.hasImported ?? false,
          hasGenerated: ps?.hasGenerated ?? false,
          promptUpdatedAt: ps?.promptUpdatedAt ?? null,
        };
      });

      // The domains the run planned and left without a result.
      const missingDomains = coverage.notEvaluated
        .filter(({ outcome }) => outcome === "MISSING")
        .map(({ domain }) => domainWithoutResult(domain, "MISSING"));

      const runDomains = new Set([...runScores, ...missingDomains].map((s) => s.domain));
      // Active domains that were not in the run are appended with a null score.
      const domainsOutsideRun = activeDomains
        .filter((domain) => !runDomains.has(domain))
        .map((domain) => domainWithoutResult(domain, null));

      latestScores = [...runScores, ...missingDomains, ...domainsOutsideRun];
    } else {
      // No completed run at all → the active set, without scores.
      latestScores = activeDomains.map((domain) => domainWithoutResult(domain, null));
    }

    const effectiveCap = computeEffectiveCap(project);
    const cycleStart = getCurrentCycleStart(project.createdAt);
    const spendAgg = await prisma.apiUsage.aggregate({
      where: { projectId: project.id, createdAt: { gte: cycleStart } },
      _sum: { costUsd: true },
    });
    const currentSpend = spendAgg._sum.costUsd ?? new Prisma.Decimal(0);
    // The estimate tracks the live active-domain count, not a fixed 16, so it
    // scales down when a prompt is switched off.
    const estimatedFullRunCost = estimateJobCost("AUDIT_FULL", {
      domainCount: await getActiveDomainCount(),
    });

    const budget = {
      currentSpend: Number(currentSpend.toFixed(4)),
      effectiveCap: effectiveCap === null ? null : Number(effectiveCap.toFixed(2)),
      estimatedFullRunCost: Number(estimatedFullRunCost.toFixed(4)),
    };
    const auditEngine = await getAuditBackendStatus();
    // Every audit of a GitHub App project checks the owner's GitHub access
    // first, so the page says when the owner has no GitHub account to check
    // with. A read of the Account row: no GitHub call. Null on other sources.
    const githubAccountLinked =
      project.repoType === "github_app"
        ? (await getGithubAccountState(project.userId)) !== "not_linked"
        : null;

    return success({
      ...project,
      auditRuns,
      githubRepoId: project.githubRepoId?.toString() ?? null,
      // The banner text and its actions follow the reason. A disconnect
      // written without one reads as a removed installation.
      disconnectReason: effectiveDisconnectReason(project),
      githubAccountLinked,
      // validateEnv() demands all six GITHUB_APP_* once one is non-blank, so a
      // non-blank slug means the App is on. A blank one is the App-off state.
      githubAppSlug: validateEnv().GITHUB_APP_SLUG?.trim() || null,
      latestScores,
      // Of the run the grade comes from. Null without a completed run.
      coverage,
      // Live overall badge for the latest completed run. The stored grade is not
      // in the response: it would bring back the grade of a partial run.
      liveGrade: liveGradeBundle
        ? { ...liveGradeBundle.overall, allClear: liveGradeBundle.allClear }
        : null,
      overallCleanupEffort: liveGradeBundle?.overall.cleanupEffort ?? null,
      latestCompletedRunId: latestCompletedRun?.id ?? null,
      comparativeBaselineRunId: comparativeBaseline?.id ?? null,
      branchBaselines,
      // False for a plain folder: the launch strip shows no branch picker.
      hasBranches: await projectHasBranches(project),
      reauditingDomain: auditOne.status === "auditing" ? auditOne.domain : null,
      auditEngineDefault: auditEngine.engine,
      isSuperAdmin: session.user.isSuperAdmin,
      allowEngineSelect: session.user.isSuperAdmin === true,
      // The prompts page redirects a non-admin to /projects, so the
      // project page shows "Configure prompts" only with this flag.
      canConfigurePrompts: session.user.role === "ADMIN",
      budget,
    });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]");
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;

    const existing = await prisma.project.findFirst({
      where: { id, userId: session.user.id, deletedAt: null },
    });
    if (!existing) return notFound("Project");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    // A strict allowlist: name, branch, description, useByok. The source of a
    // project (repoType, repoPath, installationId, githubRepoId) is set at
    // create and through the Change source route, which checks access to the
    // new repository. Any other key is refused here, never ignored.
    const parsed = projectUpdateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }
    const { name, branch, description, useByok } = parsed.data;

    // The working copy of a git folder is a clone of the project's branch.
    // Only a change is checked: the settings form sends every field, and a
    // rename must still save on a project whose branch is already missing.
    if (
      !isGithubRepoType(existing.repoType) &&
      branch !== undefined &&
      branch !== existing.branch
    ) {
      // The stored path passed the guard at create time, but FS_PROJECT_ROOT
      // can narrow and the path can become a symlink to a folder outside it.
      // Check it again before git reads it: the refusal lists branch names.
      let sourcePath: string;
      try {
        sourcePath = await assertFilesystemRepoAllowed(existing.repoPath);
      } catch (error) {
        if (error instanceof FilesystemDisabledError) {
          return badRequest("filesystem_disabled");
        }
        return badRequest("invalid_filesystem_repo_path");
      }
      try {
        await assertFsSourceBranch(sourcePath, branch);
      } catch (error) {
        if (error instanceof FsBranchNotFoundError) {
          return NextResponse.json(
            { error: error.message, code: error.code },
            { status: 400 }
          );
        }
        throw error;
      }
    }

    // No plans: enabling BYOK only needs a saved key.
    if (useByok === true) {
      const hasKey = await hasAnthropicApiKey(session.user.id);
      if (!hasKey) {
        return badRequest("Add your Anthropic API key before enabling BYOK");
      }
    }

    // A rename recomputes the slug (slug follows the current name).
    // excludeId skips the row's own slug so renaming to the same effective slug
    // is a no-op. withSlugRetry covers a unique-constraint race on the recompute.
    const project = await withSlugRetry(async () => {
      // Each field by name: an undefined field stays unchanged.
      const updateData: Pick<Prisma.ProjectUpdateInput, "name" | "branch" | "description" | "useByok" | "slug"> = {
        name,
        branch,
        description,
        useByok,
      };
      if (name !== undefined && name !== existing.name) {
        updateData.slug = await generateProjectSlug(name, {
          userId: session.user.id,
          excludeId: id,
          client: prisma,
        });
      }
      return prisma.project.update({ where: { id }, data: updateData });
    });

    log.info("[Projects] Updated", {
      action: "update",
      entity: "project",
      userId: session.user.id,
      projectId: id,
    });

    // The same serialization as GET: a BigInt does not go through JSON, and a
    // disconnect written without a reason reads as a removed installation.
    return success({
      ...project,
      githubRepoId: project.githubRepoId?.toString() ?? null,
      disconnectReason: effectiveDisconnectReason(project),
    });
  } catch (error) {
    // P2002 (unique constraint, e.g. duplicate name) → 409, P2025 (concurrent
    // delete made the target vanish) → 404; both via prismaErrorResponse.
    return prismaErrorResponse(error, "PATCH /api/projects/[id]");
  }
}

export async function DELETE(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;

    const existing = await prisma.project.findFirst({
      where: { id, userId: session.user.id, deletedAt: null },
    });
    if (!existing) return notFound("Project");

    // Soft-delete the project AND cooperatively cancel its
    // in-flight runs in one transaction, so they stop burning credits against a
    // project the user thinks is gone. A run that waits for checklist approval
    // holds the project's run slot too, so it is canceled with them. The
    // request does not kill in-flight LLM
    // calls; the workers observe CANCELED at their next isRunCanceled checkpoint
    // and abort. Coordinated with the run transition model.
    const now = new Date();
    const canceledRuns = await prisma.$transaction(async (tx) => {
      await tx.project.update({
        where: { id },
        data: { deletedAt: now },
      });
      return tx.auditRun.updateManyAndReturn({
        select: { id: true },
        where: {
          projectId: id,
          status: { in: [...RUN_SLOT_STATUSES] },
          deletedAt: null,
        },
        data: {
          status: "CANCELED",
          canceledAt: now,
          canceledBy: "project_delete",
        },
      });
    });

    for (const { id: auditRunId } of canceledRuns) {
      try {
        await removeQueuedJobsForRun(auditRunId);
      } catch (error) {
        log.warn("[Projects] Canceled run queue cleanup failed", {
          auditRunId, projectId: id, error: String(error),
        });
      }
    }

    log.info("[Projects] Soft deleted", {
      action: "delete",
      entity: "project",
      userId: session.user.id,
      projectId: id,
      canceledRuns: canceledRuns.length,
    });

    return success({ message: "Project deleted" });
  } catch (error) {
    // A concurrent delete can make the update target vanish (P2025) → 404.
    return prismaErrorResponse(error, "DELETE /api/projects/[id]");
  }
}
