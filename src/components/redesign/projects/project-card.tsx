"use client";

import Link from "next/link";
import { Play, Plus } from "lucide-react";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { EFFORT_HELP_TEXT, EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import {
  SeverityMiniBreakdown,
  gradedCount,
} from "@/components/redesign/primitives/severity-breakdown";
import { ProjectRunningBadge } from "@/components/active-runs/project-running-badge";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import type { CleanupEffort } from "@/lib/findings/grade";
import type { SeverityCounts } from "@/lib/redesign/severity";
import { infoCount, severityCount } from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";

export interface RedesignProjectCardData {
  id: string;
  slug: string;
  name: string;
  repoPath: string;
  branch: string;
  // Of the run the numbers come from. A partial run has no grade, effort or score.
  coverage?: RunCoverage | null;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  score?: number | null;
  status?: string | null;
  createdAt?: string;
  lastCompletedAt?: string | null;
  findingCount: number;
  severityCounts: SeverityCounts;
  runsCount?: number;
  isNew?: boolean;
  // Completed runs, but none on the main branch: no grade, and the row says why.
  hasOnlyOffMainRuns?: boolean;
}

function formatCardDate(dateStr: string): string {
  const d = new Date(dateStr);
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

/** The coverage of a project whose latest completed run is partial, or null. */
export function partialCoverageOf(project: RedesignProjectCardData): RunCoverage | null {
  return project.coverage && !project.coverage.complete ? project.coverage : null;
}

/**
 * On a partial run, "No findings" would read as a clean audit: the severity
 * summary shows only with something to count.
 */
export function showsSeveritySummary(project: RedesignProjectCardData): boolean {
  return (
    partialCoverageOf(project) === null ||
    gradedCount(project.severityCounts) + infoCount(project.severityCounts) > 0
  );
}

export function RedesignProjectCard({ project }: { project: RedesignProjectCardData }) {
  if (project.isNew) {
    return (
      <Link
        href={`/projects/${project.slug}`}
        className="flex h-full min-h-[220px] flex-col rounded-[10px] border border-amber-500/40 bg-card p-4 transition-colors hover:border-amber-500"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="t-h3 flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
              <ProjectRunningBadge projectId={project.id} />
            </div>
            <div className="truncate font-mono text-[11px] text-muted-foreground">
              {project.repoPath}
            </div>
          </div>
          <span className="shrink-0 rounded-[4px] bg-amber-500 px-[7px] py-[3px] font-mono text-[9.5px] font-semibold tracking-[0.08em] text-ink-1000">
            NEW
          </span>
        </div>
        <div className="mt-4 flex-1">
          <p className="text-[13px] leading-5 text-muted-foreground">
            No audits yet — run your first one to generate a baseline.
          </p>
          <p className="mt-2 font-mono text-[10.5px] text-muted-foreground/70">
            Its duration depends on the repo size and the engine.
          </p>
        </div>
        <div className="mt-4">
          <span className="inline-flex items-center gap-1.5 rounded-[6px] bg-amber-500 px-3 py-1.5 font-mono text-[11px] font-semibold text-ink-1000">
            <Play className="h-3 w-3 fill-current" />
            Run first audit
          </span>
        </div>
      </Link>
    );
  }

  const critical = severityCount(project.severityCounts, "critical");
  const partialCoverage = partialCoverageOf(project);

  return (
    <Link
      href={`/projects/${project.slug}`}
      className="flex h-full min-h-[220px] flex-col rounded-[10px] border bg-card p-4 transition-colors hover:border-amber-500"
    >
      <div className="flex items-start gap-3">
        <GradePill grade={project.grade} size="md" />
        <div className="min-w-0 flex-1">
          <div className="t-h3 flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate">{project.name}</span>
            <ProjectRunningBadge projectId={project.id} />
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            {project.repoPath}
          </div>
        </div>
        {/* The card is one link, so no focusable tooltip fits inside it. The
            help is a title for the mouse and sr-only text for a screen reader. */}
        <div className="flex shrink-0 cursor-help flex-col items-center gap-1" title={EFFORT_HELP_TEXT}>
          <EffortBadge effort={project.cleanupEffort ?? null} size="md" />
          <span className="font-mono text-[9.5px] uppercase leading-none tracking-[0.06em] text-muted-foreground">
            Effort
          </span>
          <span className="sr-only">. {EFFORT_HELP_TEXT}</span>
        </div>
      </div>
      {/* The card has no run list: it cannot tell runs on another branch from
          runs on this branch from before it became the main branch. Neither
          counts, so the note names neither. */}
      {project.hasOnlyOffMainRuns ? (
        <p className="my-4 text-[13px] leading-5 text-muted-foreground">
          No grade yet. Runs started off the main branch do not count.
        </p>
      ) : (
        <div className="my-4 space-y-3">
          {/* No links in it: the card is one link. */}
          <CoverageNotice coverage={partialCoverage} />
          {showsSeveritySummary(project) && (
            <SeverityMiniBreakdown counts={project.severityCounts} />
          )}
        </div>
      )}
      <div className="mt-auto flex items-center justify-between gap-2 border-t pt-3 font-mono text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate">{project.branch}</span>
        {/* "0 critical" in green would read as a clean audit: of the main branch,
            or of the domains a partial run left out. */}
        {!project.hasOnlyOffMainRuns && (partialCoverage === null || critical > 0) && (
          <span className={cn("shrink-0", critical === 0 && "text-grade-a")}>
            {critical} critical
          </span>
        )}
        {project.lastCompletedAt && (
          <span className="shrink-0">{formatCardDate(project.lastCompletedAt)}</span>
        )}
      </div>
    </Link>
  );
}

export function AddProjectTile() {
  return (
    <Link
      href="/projects/new"
      className="flex min-h-[212px] items-center justify-center rounded-[10px] border border-dashed bg-muted/20 text-sm text-muted-foreground hover:border-amber-500 hover:text-foreground"
    >
      <span className="inline-flex items-center gap-2">
        <Plus className="h-4 w-4" />
        Add project
      </span>
    </Link>
  );
}
