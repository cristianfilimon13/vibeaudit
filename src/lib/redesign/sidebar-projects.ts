import { COVERAGE_RESULT_SELECT } from "@/lib/audit/run-coverage";
import { prisma } from "@/lib/prisma";
import { severityOrder } from "@/lib/findings/grade";
import { LAST_COMPLETED_RUN_ARGS, liveGradesForRuns } from "@/lib/findings/live-counts";
import type { SidebarProject } from "@/lib/redesign/sidebar-types";
import type { SeverityKey } from "@/lib/redesign/severity";

/**
 * The sidebar's project list. Each project shows its latest COMPLETED run with the
 * project page's numbers: the live grade and the grade-bearing severity counts
 * (visible, OPEN or RESOLVED, at the reviewer's severity). A run still in progress
 * is not the "last run" yet, so its partial findings stay out.
 */
export async function getSidebarProjects(userId: string): Promise<SidebarProject[]> {
  // Fetch only what the coverage of the latest completed run reads (not its findings).
  // The counts come from one groupBy scoped to those results, so the sidebar
  // never hydrates finding rows. It is not cached: a cached count went stale
  // after a status change or a newly completed run, and the scoped groupBy runs
  // on the `auditResultId` indexes, like the projects list.
  const projects = await prisma.project.findMany({
    where: { userId, deletedAt: null },
    orderBy: { updatedAt: "desc" },
    take: 8,
    select: {
      id: true,
      slug: true,
      name: true,
      auditRuns: {
        ...LAST_COMPLETED_RUN_ARGS,
        select: {
          phasePlan: true,
          results: { where: { deletedAt: null }, select: COVERAGE_RESULT_SELECT },
        },
      },
    },
  });

  const liveByProject = await liveGradesForRuns(
    new Map(projects.map((project) => [project.id, project.auditRuns[0] ?? null]))
  );

  return projects.map((project) => {
    const live = liveByProject.get(project.id) ?? null;

    const counts: Partial<Record<SeverityKey, number>> = {};
    let findingCount = 0;
    for (const severity of severityOrder) {
      const n = live?.overall.counts[severity] ?? 0;
      if (n === 0) continue;
      counts[severity.toLowerCase() as SeverityKey] = n;
      findingCount += n;
    }

    return {
      id: project.id,
      name: project.name,
      href: `/projects/${project.slug}`,
      coverage: live?.coverage ?? null,
      grade: live?.overall.grade ?? null,
      cleanupEffort: live?.overall.cleanupEffort ?? null,
      findingCount,
      severityCounts: counts,
    };
  });
}
