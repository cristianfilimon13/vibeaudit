"use client";

import Link from "next/link";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { BigSeverityBar } from "@/components/redesign/primitives/severity-bar";
import { SeverityLetterCounts } from "@/components/redesign/primitives/severity-breakdown";
import { ProjectRunningBadge } from "@/components/active-runs/project-running-badge";
import type { SidebarProject } from "@/lib/redesign/sidebar-types";

const emptyLineClassName =
  "rounded-[8px] border border-dashed border-ink-800 p-3 text-xs text-ink-300";

export function SidebarProjects({
  projects,
  query,
}: {
  projects: SidebarProject[];
  query: string;
}) {
  if (projects.length === 0) {
    return (
      <div className={emptyLineClassName}>
        No projects yet. Connect a repo to run your first audit.
      </div>
    );
  }

  // The sidebar holds only the most recent projects, so a filter on this list
  // alone would hide an older match. A non-empty query always ends with a link
  // that hands it to the full search on the Projects page, also under partial
  // matches.
  const search = query.trim();
  const needle = search.toLowerCase();
  const visible = needle
    ? projects.filter((project) => project.name.toLowerCase().includes(needle))
    : projects;

  const fullSearchLink = (
    <Link
      href={"/projects?search=" + encodeURIComponent(search)}
      className="mt-1 block break-words text-ink-100 underline underline-offset-2 hover:text-ink-0"
    >
      {`Search all projects for "${search}"`}
    </Link>
  );

  if (visible.length === 0) {
    return (
      <div className={emptyLineClassName}>
        <p>No recent project matches.</p>
        {fullSearchLink}
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {visible.map((project) => {
        // A partial run has no grade and no effort: the message stands in their place.
        const partialCoverage =
          project.coverage && !project.coverage.complete ? project.coverage : null;
        // An empty bar and "0 findings" would read as a clean audit.
        const showsCounts = partialCoverage === null || project.findingCount > 0;
        return (
          <Link
            key={project.id}
            href={project.href}
            className="block rounded-[8px] border border-transparent p-2 transition-colors hover:border-ink-800 hover:bg-ink-900/50"
          >
            <div className="flex items-center gap-2">
              {!partialCoverage && (
                <div className="flex items-center gap-1.5">
                  <GradePill grade={project.grade} size="sm" />
                  <EffortBadge effort={project.cleanupEffort ?? null} size="sm" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-100 dark:text-ink-100">
                    {project.name}
                  </span>
                  <ProjectRunningBadge projectId={project.id} />
                </div>
                {showsCounts && (
                  <div className="font-mono text-[10px] text-ink-300">
                    {project.findingCount} findings
                  </div>
                )}
              </div>
            </div>
            {/* The sidebar is dark in both themes, so the colors are fixed. No
                links in the message: the row is one link. */}
            <CoverageNotice
              coverage={partialCoverage}
              className="mt-2 gap-1.5 bg-amber-500/10 px-2 py-1.5 text-xs text-ink-100 [&>svg]:text-amber-300"
            />
            {showsCounts && (
              <>
                <BigSeverityBar counts={project.severityCounts} height={11} className="mt-2" />
                <SeverityLetterCounts
                  counts={project.severityCounts}
                  className="mt-1.5 text-ink-300"
                />
              </>
            )}
          </Link>
        );
      })}
      {search && <div className="px-2 text-xs">{fullSearchLink}</div>}
    </div>
  );
}
