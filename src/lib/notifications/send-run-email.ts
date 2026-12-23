import { prisma } from "@/lib/prisma";
import { coverageMessage } from "@/lib/audit/coverage-message";
import {
  COVERAGE_RESULT_SELECT,
  frozenOverallGrade,
  newestResultPerDomain,
  runCoverage,
} from "@/lib/audit/run-coverage";
import { gradeToScore } from "@/lib/redesign/severity";
import { log } from "@/lib/logger";
import { sendEmail } from "@/lib/notifications/email";
import { validateEnv } from "@/lib/env";
import { getEffectivePrefs } from "@/lib/notifications/prefs";
import { claimEmailThrottle } from "@/lib/notifications/throttle";
import { renderRunCompleteEmail } from "@/lib/notifications/templates/run-complete";
import { renderRunFailedEmail } from "@/lib/notifications/templates/run-failed";

async function getRunEmailContext(auditRunId: string) {
  const run = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    select: {
      id: true,
      slug: true,
      status: true,
      projectId: true,
      overallGrade: true,
      overallGradeRefined: true,
      phasePlan: true,
      errorMessage: true,
      createdAt: true,
      results: {
        where: { deletedAt: null }, // Live results only
        select: { ...COVERAGE_RESULT_SELECT, score: true, scoreRefined: true },
      },
      refinementRun: {
        select: {
          status: true,
          findingsInput: true,
          reviewerCallsCount: true,
          reviewerCallsFailed: true,
        },
      },
      project: {
        select: {
          id: true,
          slug: true,
          name: true,
          user: {
            select: {
              id: true,
              email: true,
              notificationPrefs: true,
            },
          },
        },
      },
    },
  });

  if (!run) return null;

  const runNumber = await prisma.auditRun.count({
    where: {
      projectId: run.projectId,
      deletedAt: null,
      createdAt: { lte: run.createdAt },
    },
  });

  // When refinement succeeded, surface the refined view (matches dashboard /
  // run-detail). When it FAILED we fall back to raw — keeps email parity with
  // share endpoint's unrefinedFallback path.
  const useRefined = run.refinementRun?.status !== "FAILED";
  const coverage = runCoverage(run.phasePlan, run.results, run.status);
  const overallGrade = frozenOverallGrade(
    {
      status: run.status,
      overallGrade: run.overallGrade,
      overallGradeRefined: useRefined ? run.overallGradeRefined : null,
    },
    coverage,
  );
  const scores = newestResultPerDomain(run.results)
    .map((result) => (useRefined ? result.scoreRefined ?? result.score : result.score))
    .filter((score): score is number => typeof score === "number");
  const score = coverage.complete ? overallScore(scores, overallGrade) : null;

  const appUrl = validateEnv().NEXT_PUBLIC_APP_URL;
  const refinementDisclaimer =
    run.refinementRun?.status === "PARTIAL_FAILED"
      ? {
          kind: "partial" as const,
          reviewedCount: Math.max(
            0,
            run.refinementRun.reviewerCallsCount - run.refinementRun.reviewerCallsFailed
          ),
          totalCount: run.refinementRun.findingsInput,
          helpUrl: `${appUrl}/help/quality-review`,
        }
      : run.refinementRun?.status === "FAILED"
        ? {
            kind: "failed" as const,
            helpUrl: `${appUrl}/help/quality-review`,
          }
        : undefined;
  return {
    run,
    user: run.project.user,
    projectName: run.project.name,
    runNumber,
    score,
    overallGrade,
    coverageMessage: coverageMessage(coverage),
    dashboardUrl: `${appUrl}/projects/${run.project.slug}/runs/${run.slug}`,
    refinementDisclaimer,
  };
}

/** The mean domain score, else the score of the grade. Null without either. */
function overallScore(scores: number[], grade: string | null): number | null {
  if (scores.length > 0) {
    return Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length);
  }
  return grade === null ? null : gradeToScore(grade);
}

export async function sendRunCompleteEmail(auditRunId: string) {
  const context = await getRunEmailContext(auditRunId);
  if (!context?.user.email) return { skipped: true as const, reason: "missing-email" };

  const prefs = getEffectivePrefs(context.user);
  if (!prefs.emailOnRunComplete) {
    return { skipped: true as const, reason: "prefs-disabled" };
  }

  const claimed = await claimEmailThrottle(context.user.id);
  if (!claimed) {
    log.info("[Notifications] Email throttled", {
      userId: context.user.id,
      auditRunId,
      type: "run-complete",
    });
    return { skipped: true as const, reason: "throttled" };
  }

  const email = renderRunCompleteEmail({
    projectName: context.projectName,
    runNumber: context.runNumber,
    grade: context.overallGrade,
    score: context.score,
    coverageMessage: context.coverageMessage,
    dashboardUrl: context.dashboardUrl,
    refinementDisclaimer: context.refinementDisclaimer,
  });

  return sendEmail({ to: context.user.email, ...email });
}

export async function sendRunFailedEmail(auditRunId: string) {
  const context = await getRunEmailContext(auditRunId);
  // The failed email goes out only for a run that is FAILED when the email is
  // built: a run canceled after the failure was queued gets no email.
  if (context && context.run.status !== "FAILED") {
    log.info("[Notifications] Run is not failed; skipping failed email", {
      auditRunId,
      status: context.run.status,
    });
    return { skipped: true as const, reason: "not-failed" };
  }
  if (!context?.user.email) return { skipped: true as const, reason: "missing-email" };

  const prefs = getEffectivePrefs(context.user);
  if (!prefs.emailOnRunFailed) {
    return { skipped: true as const, reason: "prefs-disabled" };
  }

  const claimed = await claimEmailThrottle(context.user.id);
  if (!claimed) {
    log.info("[Notifications] Email throttled", {
      userId: context.user.id,
      auditRunId,
      type: "run-failed",
    });
    return { skipped: true as const, reason: "throttled" };
  }

  const email = renderRunFailedEmail({
    projectName: context.projectName,
    runNumber: context.runNumber,
    errorMessage: context.run.errorMessage,
    dashboardUrl: context.dashboardUrl,
  });

  return sendEmail({ to: context.user.email, ...email });
}
