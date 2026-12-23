"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ChevronRight, Info } from "lucide-react";
import { Tooltip } from "radix-ui";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { EFFORT_HELP_TEXT, EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { gradedCount } from "@/components/redesign/primitives/severity-breakdown";
import {
  SeverityMixBar,
  SeverityMixCount,
  SeverityMixFooter,
  SeverityMixHeader,
  severityMixColumns,
} from "@/components/redesign/primitives/severity-mix";
import { SortHeader, type SortDir } from "@/components/redesign/projects/sort-header";
import {
  partialCoverageOf,
  showsSeveritySummary,
  type RedesignProjectCardData,
} from "@/components/redesign/projects/project-card";
import { severityCount, type SeverityKey } from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";

type SortKey = "name" | "grade" | "score" | "findings" | SeverityKey | "runs" | "lastRun";

const GRADE_ORDER = "FDCBA";

function gradeRank(grade: string | null): number {
  if (!grade) return -1;
  const idx = GRADE_ORDER.indexOf(grade.toUpperCase());
  return idx === -1 ? -1 : idx;
}

function formatTableDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  const d = new Date(dateStr);
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

// The table reacts to its own width (container query on the panel):
// below 820px Score and Runs hide, below 760px the count columns hide, and
// below 460px (a phone) Last run hides so the bar keeps room.
// Each step drops the hidden columns from the template too.
// The 820px template has 488px of fixed columns: at 620px that left Project
// ~50px, so the count columns go at 760px (Project ~120px).
const GRID_COLS = cn(
  "[grid-template-columns:minmax(0,1.6fr)_56px_72px_60px_minmax(0,1.4fr)_44px_44px_44px_44px_52px_56px_104px_28px]",
  "@max-[820px]:[grid-template-columns:minmax(0,1.6fr)_56px_72px_minmax(0,1.4fr)_44px_44px_44px_44px_52px_104px_28px]",
  "@max-[760px]:[grid-template-columns:minmax(0,1.6fr)_48px_64px_minmax(0,1.2fr)_84px_20px]",
  "@max-[460px]:[grid-template-columns:minmax(0,1fr)_44px_60px_minmax(0,1fr)_16px]",
  "@max-[460px]:px-4"
);
const OPTIONAL_COL = "@max-[820px]:hidden";
const COUNT_COL = "@max-[760px]:hidden";
const LAST_RUN_COL = "@max-[460px]:hidden";
const INFO_DIVIDER = "border-l border-dashed border-ink-300 dark:border-white/20";

function EffortHeader() {
  return (
    <Tooltip.Provider delayDuration={150}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button
            type="button"
            className="inline-flex cursor-help items-center gap-1 rounded-sm font-mono text-[9.5px] uppercase tracking-[0.08em] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Effort
            <Info aria-hidden="true" className="h-3 w-3 opacity-70" />
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side="top"
            sideOffset={6}
            className="z-50 max-w-[260px] rounded-md bg-ink-900 px-2.5 py-1.5 text-xs leading-snug text-ink-0 dark:bg-ink-100 dark:text-ink-1000"
          >
            {EFFORT_HELP_TEXT}
            <Tooltip.Arrow className="fill-ink-900 dark:fill-ink-100" />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

export function ProjectsTable({
  projects,
  emptyState,
}: {
  projects: RedesignProjectCardData[];
  /** Shown in the rows area when there are no rows: no projects, no match, or a load error. */
  emptyState: React.ReactNode;
}) {
  const [sortKey, setSortKey] = useState<SortKey | null>("findings");
  const [sortDir, setSortDir] = useState<SortDir>("desc");

  function toggle(key: SortKey) {
    if (sortKey !== key) {
      setSortKey(key);
      setSortDir("desc");
      return;
    }
    if (sortDir === "desc") setSortDir("asc");
    else if (sortDir === "asc") {
      setSortDir(null);
      setSortKey(null);
    } else {
      setSortDir("desc");
    }
  }

  function dirFor(key: SortKey): SortDir {
    return sortKey === key ? sortDir : null;
  }

  const sorted = useMemo(() => {
    if (!sortKey || sortDir === null) return projects;
    const dir = sortDir === "asc" ? 1 : -1;
    return [...projects].sort((a, b) => {
      switch (sortKey) {
        case "name":
          return a.name.localeCompare(b.name) * dir;
        case "grade":
          return (gradeRank(a.grade) - gradeRank(b.grade)) * dir;
        case "score":
          return ((a.score ?? -1) - (b.score ?? -1)) * dir;
        case "findings":
          return (gradedCount(a.severityCounts) - gradedCount(b.severityCounts)) * dir;
        case "critical":
        case "high":
        case "medium":
        case "low":
        case "info":
          return (
            (severityCount(a.severityCounts, sortKey) - severityCount(b.severityCounts, sortKey)) *
            dir
          );
        case "runs":
          return ((a.runsCount ?? 0) - (b.runsCount ?? 0)) * dir;
        case "lastRun":
          return (
            (new Date(a.lastCompletedAt ?? 0).getTime() -
              new Date(b.lastCompletedAt ?? 0).getTime()) *
            dir
          );
        default:
          return 0;
      }
    });
  }, [projects, sortKey, sortDir]);

  // One scale for every row: the longest bar is the project with the most graded findings.
  const gradedMax = Math.max(
    0,
    ...projects.filter((project) => !project.isNew).map((project) => gradedCount(project.severityCounts))
  );
  const hasAuditedRows = sorted.some((project) => !project.isNew);

  return (
    <div className="@container overflow-hidden rounded-[12px] border bg-card">
      {/* Panel header */}
      <div className="flex items-center gap-2 border-b px-5 py-3">
        <h2 className="text-base font-semibold tracking-tight-2">Projects</h2>
        <span className="font-mono text-[12px] text-muted-foreground">
          click any column to sort
        </span>
      </div>

      {/* Column headers */}
      <div className={cn("grid items-stretch border-b px-5", GRID_COLS)}>
        <div className="flex items-center py-2.5">
          <SortHeader label="Project" dir={dirFor("name")} onToggle={() => toggle("name")} />
        </div>
        <div className="flex items-center justify-center py-2.5">
          <SortHeader label="Grade" dir={dirFor("grade")} onToggle={() => toggle("grade")} />
        </div>
        <div className="flex items-center justify-center py-2.5">
          <EffortHeader />
        </div>
        <div className={cn("flex items-center py-2.5", OPTIONAL_COL)}>
          <SortHeader label="Score" dir={dirFor("score")} onToggle={() => toggle("score")} />
        </div>
        <div className="flex items-center py-2.5">
          <SortHeader
            label="Graded findings"
            dir={dirFor("findings")}
            onToggle={() => toggle("findings")}
          />
        </div>
        {severityMixColumns.map((column) => (
          <div
            key={column.severity}
            className={cn(
              "flex items-center justify-center py-2.5",
              COUNT_COL,
              column.severity === "info" && INFO_DIVIDER
            )}
          >
            <SortHeader
              label={<SeverityMixHeader column={column} />}
              dir={dirFor(column.severity)}
              onToggle={() => toggle(column.severity)}
            />
          </div>
        ))}
        <div className={cn("flex items-center justify-center py-2.5", OPTIONAL_COL)}>
          <SortHeader label="Runs" dir={dirFor("runs")} onToggle={() => toggle("runs")} />
        </div>
        <div className={cn("flex items-center py-2.5", LAST_RUN_COL)}>
          <SortHeader
            label="Last Run"
            dir={dirFor("lastRun")}
            onToggle={() => toggle("lastRun")}
          />
        </div>
        <span />
      </div>

      {/* Rows */}
      <div>
        {sorted.map((project) => {
          const isNew = !!project.isNew;
          // Numbers exist only for the main branch.
          const hasNoNumbers = isNew || !!project.hasOnlyOffMainRuns;
          // A partial run has findings, but no grade, effort or score.
          const partialCoverage = partialCoverageOf(project);
          const hasNoGrade = hasNoNumbers || partialCoverage !== null;
          const hasNoCounts = hasNoNumbers || !showsSeveritySummary(project);
          const dash = <span className="text-muted-foreground">—</span>;

          return (
            <div
              key={project.id}
              className={cn(
                "group relative grid w-full cursor-pointer items-stretch border-b px-5 text-left transition-colors last:border-b-0 hover:bg-muted/30 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring",
                GRID_COLS
              )}
              data-testid="projects-table-row"
            >
              {/* Full-row overlay link: makes the whole row navigable with a
                  single interactive element (no nested-interactive a11y violation).
                  It is removed from the tab order + a11y tree (tabIndex/aria-hidden)
                  so it doesn't create a second focus stop to the same href — the
                  visible title link below (z-10) is the keyboard/SR target (R5). */}
              <Link
                href={`/projects/${project.slug}`}
                tabIndex={-1}
                aria-hidden="true"
                className="absolute inset-0 z-0 rounded-[inherit]"
              />
              {/* Project */}
              <div className="relative z-10 flex min-w-0 flex-col justify-center py-3 pr-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Link
                    href={`/projects/${project.slug}`}
                    className="truncate text-sm font-semibold text-foreground hover:text-amber-600 focus-visible:outline-none"
                  >
                    {project.name}
                  </Link>
                  {isNew && (
                    <span className="shrink-0 rounded-[4px] bg-amber-500 px-[6px] py-[2px] font-mono text-[12px] font-semibold tracking-[0.08em] text-ink-1000">
                      NEW
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[12px] text-muted-foreground">
                  {project.repoPath}
                  <span className="mx-1.5 opacity-50">·</span>
                  {project.branch}
                </div>
              </div>

              {/* Grade */}
              <div className="flex items-center justify-center py-3 font-mono text-[13px]">
                {hasNoGrade ? dash : <GradePill grade={project.grade} size="sm" />}
              </div>

              {/* Effort */}
              <div className="flex items-center justify-center py-3 font-mono text-[13px]">
                {hasNoGrade ? dash : <EffortBadge effort={project.cleanupEffort ?? null} size="sm" />}
              </div>

              {/* Score */}
              <div className={cn("flex items-center py-3 font-mono text-[13px] tabular-nums", OPTIONAL_COL)}>
                {hasNoGrade || project.score == null ? (
                  dash
                ) : (
                  <span className="font-semibold text-foreground">{project.score}</span>
                )}
              </div>

              {/* Graded findings */}
              <div className="flex min-w-0 items-center py-3 pr-2">
                {hasNoNumbers ? (
                  <span
                    className="truncate font-mono text-[12px] text-muted-foreground"
                    title={isNew ? undefined : `Only runs on ${project.branch} count in the grade.`}
                  >
                    {isNew ? "no audits yet" : `no audits on ${project.branch} yet`}
                  </span>
                ) : (
                  <div className="w-full min-w-0 space-y-2">
                    {!hasNoCounts && (
                      <SeverityMixBar counts={project.severityCounts} max={gradedMax} />
                    )}
                    {/* No links in it: the row is one link. */}
                    <CoverageNotice
                      coverage={partialCoverage}
                      className="gap-1.5 border-0 bg-transparent p-0 text-xs dark:bg-transparent"
                    />
                  </div>
                )}
              </div>

              {/* Crit / High / Med / Low / Info */}
              {severityMixColumns.map((column) => (
                <div
                  key={column.severity}
                  className={cn(
                    "flex items-center justify-center py-3 font-mono text-[12.5px]",
                    COUNT_COL,
                    column.severity === "info" && INFO_DIVIDER
                  )}
                >
                  {hasNoCounts ? (
                    dash
                  ) : (
                    <SeverityMixCount
                      count={severityCount(project.severityCounts, column.severity)}
                      strong={column.strong}
                    />
                  )}
                </div>
              ))}

              {/* Runs */}
              <div
                className={cn(
                  "flex items-center justify-center py-3 font-mono text-[13px] tabular-nums text-muted-foreground",
                  OPTIONAL_COL
                )}
              >
                {project.runsCount ?? 0}
              </div>

              {/* Last Run */}
              <div className={cn("flex items-center py-3 font-mono text-[12px] text-muted-foreground", LAST_RUN_COL)}>
                {hasNoNumbers ? "—" : formatTableDate(project.lastCompletedAt)}
              </div>

              {/* Chevron */}
              <div className="flex items-center justify-end">
                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/50 group-hover:text-muted-foreground" />
              </div>
            </div>
          );
        })}

        {sorted.length === 0 && (
          <div className="px-5 py-10 text-center font-mono text-[12px] text-muted-foreground">
            {emptyState}
          </div>
        )}
      </div>

      {hasAuditedRows && <SeverityMixFooter max={gradedMax} className="px-5 pb-3" />}
    </div>
  );
}
