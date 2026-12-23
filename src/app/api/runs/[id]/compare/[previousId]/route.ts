import { NextRequest } from "next/server";
import {
  getAuthSession,
  success,
  unauthorized,
  notFound,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isNewFinding } from "@/lib/findings/tiers";
import type { DomainOutcome, RunCoverage } from "@/lib/audit/coverage-message";
import type { ComparisonSummary } from "@/lib/audit/lineage/reconcile";
import { frozenOverallGrade, newestResultPerDomain, runCoverage } from "@/lib/audit/run-coverage";
import { DOMAIN_ORDER } from "@/lib/domain-labels";
import type { AuditDomain } from "@/generated/prisma";

type RouteContext = { params: Promise<{ id: string; previousId: string }> };

/** The outcome of every domain of a run. A domain that is not in the map was not in the run. */
function outcomesByDomain(
  results: ReadonlyArray<{ auditPrompt: { domain: AuditDomain } }>,
  coverage: RunCoverage,
): Map<AuditDomain, DomainOutcome> {
  const outcomes = new Map<AuditDomain, DomainOutcome>(
    results.map((result) => [result.auditPrompt.domain, "EVALUATED"]),
  );
  for (const { domain, outcome } of coverage.notEvaluated) outcomes.set(domain, outcome);
  return outcomes;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: currentId, previousId } = await context.params;

    const [current, previous] = await Promise.all([
      prisma.auditRun.findFirst({
        where: {
          id: currentId,
          project: { userId: session.user.id, deletedAt: null },
          deletedAt: null,
        },
        include: {
          refinementRun: { select: { status: true } },
          results: {
            where: { deletedAt: null },
            include: {
              auditPrompt: { select: { domain: true } },
              findings: {
                where: { visibleInReport: true, deletedAt: null },
                select: {
                  id: true,
                  severity: true,
                  title: true,
                  status: true,
                  lineageStatus: true,
                },
              },
            },
          },
        },
      }),
      prisma.auditRun.findFirst({
        where: {
          id: previousId,
          project: { userId: session.user.id, deletedAt: null },
          deletedAt: null,
        },
        include: {
          refinementRun: { select: { status: true } },
          results: {
            where: { deletedAt: null },
            include: {
              auditPrompt: { select: { domain: true } },
              findings: {
                where: { visibleInReport: true, deletedAt: null },
                select: {
                  id: true,
                  severity: true,
                  title: true,
                  status: true,
                  lineageStatus: true,
                },
              },
            },
          },
        },
      }),
    ]);

    if (!current) return notFound("Current audit run");
    if (!previous) return notFound("Previous audit run");

    if (current.projectId !== previous.projectId) {
      return badRequest("Both runs must belong to the same project");
    }
    // A run that did not complete has domains with no answer yet: an absent
    // finding there is not a change.
    if (current.status !== "COMPLETED" || previous.status !== "COMPLETED") {
      return badRequest("Both runs must be completed");
    }

    const currentCoverage = runCoverage(current.phasePlan, current.results);
    const previousCoverage = runCoverage(previous.phasePlan, previous.results);
    const currentResults = newestResultPerDomain(current.results);
    const previousResults = newestResultPerDomain(previous.results);
    const currentOutcomes = outcomesByDomain(currentResults, currentCoverage);
    const previousOutcomes = outcomesByDomain(previousResults, previousCoverage);

    // One row per domain of either run. A domain that was not audited has no
    // grade: a failed audit can still store one, from its static findings alone.
    const gradeChanges = [...new Set([...currentOutcomes.keys(), ...previousOutcomes.keys()])]
      .sort((a, b) => DOMAIN_ORDER.indexOf(a) - DOMAIN_ORDER.indexOf(b))
      .map((domain) => {
        const currentOutcome = currentOutcomes.get(domain) ?? null;
        const previousOutcome = previousOutcomes.get(domain) ?? null;
        const cr =
          currentOutcome === "EVALUATED"
            ? currentResults.find((r) => r.auditPrompt.domain === domain)
            : undefined;
        const pr =
          previousOutcome === "EVALUATED"
            ? previousResults.find((r) => r.auditPrompt.domain === domain)
            : undefined;
        return {
          domain,
          currentOutcome,
          previousOutcome,
          currentGrade: cr?.gradeRefined ?? cr?.grade ?? null,
          previousGrade: pr?.gradeRefined ?? pr?.grade ?? null,
          currentScore: cr?.scoreRefined ?? cr?.score ?? null,
          previousScore: pr?.scoreRefined ?? pr?.score ?? null,
        };
      });

    // Derive new/resolved from reconcile lineage, the same truth
    // run-detail uses (`tierOf`/`isNewFinding`), instead of a title-set diff that
    // double-counts a reworded finding (old title as resolved, new as new) and
    // re-surfaces suppressed accepted-risk/false-positive as new.
    //
    // Lineage on the current run is relative to its OWN `previousRunId`, so it is
    // only valid when the run being compared against IS that lineage parent and
    // reconcile actually ran. Otherwise fall back to the labeled legacy title-diff.
    const lineageValid =
      current.previousRunId === previousId && current.reconciledAt != null;

    let newFindings: (typeof current.results)[number]["findings"];
    let resolvedFindings: (typeof current.results)[number]["findings"];
    let classification: "lineage" | "legacy";
    let carriedCount: number | null;

    if (lineageValid) {
      // After reconcile, every relevant row lives on the CURRENT run: NEW (fresh),
      // CARRIED_OVER (matched, neither new nor resolved), RESOLVED (copied forward,
      // visibleInReport). Suppressed re-emissions are visibleInReport:false → already
      // excluded by the select, so they never appear as new.
      // A RESOLVED row stays also when the audit of its domain failed: the re-check
      // read the code on its own.
      const currentFindings = currentResults.flatMap((r) => r.findings);
      newFindings = currentFindings.filter((f) => isNewFinding(f));
      resolvedFindings = currentFindings.filter(
        (f) => f.lineageStatus === "RESOLVED"
      );
      classification = "lineage";
      const summary = current.comparisonSummary as ComparisonSummary | null;
      carriedCount = summary?.carriedCount ?? null;
    } else {
      // This diff reads an absent title as a change, so it lists findings only of a
      // domain that both runs audited. Without an audit, the title is absent
      // because nobody looked.
      const auditedNow = (r: { auditPrompt: { domain: AuditDomain } }) =>
        currentOutcomes.get(r.auditPrompt.domain) === "EVALUATED";
      const auditedBefore = (r: { auditPrompt: { domain: AuditDomain } }) =>
        previousOutcomes.get(r.auditPrompt.domain) === "EVALUATED";
      // A title counts as present from every domain that its own run audited. The
      // visible copy of a finding can move to another domain when one fails.
      const currentAudited = currentResults.filter(auditedNow);
      const previousAudited = previousResults.filter(auditedBefore);
      const currentTitles = new Set(currentAudited.flatMap((r) => r.findings.map((f) => f.title)));
      const previousTitles = new Set(previousAudited.flatMap((r) => r.findings.map((f) => f.title)));
      newFindings = currentAudited
        .filter(auditedBefore)
        .flatMap((r) => r.findings)
        .filter((f) => !previousTitles.has(f.title));
      resolvedFindings = previousAudited
        .filter(auditedNow)
        .flatMap((r) => r.findings)
        .filter((f) => !currentTitles.has(f.title));
      classification = "legacy";
      carriedCount = null;
    }

    log.debug("[Runs] compare fetched", {
      userId: session.user.id,
      currentId,
      previousId,
      classification,
    });
    return success({
      currentRun: {
        id: current.id,
        overallGrade: frozenOverallGrade(current, currentCoverage),
        coverage: currentCoverage,
        gradingModel: current.gradingModel,
        completedAt: current.completedAt,
      },
      previousRun: {
        id: previous.id,
        overallGrade: frozenOverallGrade(previous, previousCoverage),
        coverage: previousCoverage,
        gradingModel: previous.gradingModel,
        completedAt: previous.completedAt,
      },
      refinementStatus: {
        current: current.refinementRun?.status ?? null,
        previous: previous.refinementRun?.status ?? null,
      },
      classification,
      gradeChanges,
      newFindings,
      resolvedFindings,
      summary: {
        newCount: newFindings.length,
        resolvedCount: resolvedFindings.length,
        carriedCount,
      },
    });
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/compare/[previousId]");
  }
}
