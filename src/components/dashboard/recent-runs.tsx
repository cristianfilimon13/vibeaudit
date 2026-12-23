"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Folder, RotateCcw, Search } from "lucide-react";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { BigSeverityBar } from "@/components/redesign/primitives/severity-bar";
import { SeverityLetterCounts } from "@/components/redesign/primitives/severity-breakdown";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { OFF_MAIN_SHORT_NOTE, runSourceLabel } from "@/lib/audit/run-source-label";
import type { CleanupEffort } from "@/lib/findings/grade";
import { WATCHDOG_MAX_RETRIES } from "@/lib/watchdog-constants";
import { cn } from "@/lib/utils";
import type { SeverityCounts } from "@/lib/redesign/severity";

export interface DashboardRun {
  id: string;
  slug: string;
  status: string;
  retryCount: number;
  overallGrade: string | null;
  overallCleanupEffort: CleanupEffort | null;
  // Of a completed run. A partial run has no grade, effort or score.
  coverage?: RunCoverage | null;
  branch?: string | null;
  headSha?: string | null;
  // The run audited another branch than the main one.
  offMain?: boolean;
  completedAt: string | null;
  createdAt: string;
  startedAt: string | null;
  errorMessage: string | null;
  project: { id: string; slug: string; name: string };
  runNumber: number;
  score: number | null;
  findingCount: number;
  severityCounts: { CRITICAL: number; HIGH: number; MEDIUM: number; LOW: number; INFO: number };
  durationMs: number | null;
}

function formatRunDate(iso: string): string {
  const d = new Date(iso);
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}, ${h}:${m}`;
}

function formatDuration(ms: number | null): string {
  if (ms === null || ms <= 0) return "—";
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

function StatusCell({ status, retryCount }: { status: string; retryCount: number }) {
  if (status === "COMPLETED") {
    return (
      <span className="flex items-center gap-1.5 font-mono text-[11px] text-ink-700 dark:text-ink-200">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-severity-low" />
        COMPLETE
      </span>
    );
  }
  if (status === "FAILED") {
    return (
      <span className="flex items-center gap-1.5 font-mono text-[11px] text-severity-critical">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-severity-critical" />
        FAILED
      </span>
    );
  }
  if (status === "RUNNING" || status === "PARSING") {
    return (
      <span className="flex items-center gap-1 font-mono text-[11px] text-amber-700 dark:text-amber-400">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
        <span className="-ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/60" />
        <span className="ml-0.5">
          RUNNING{retryCount > 0 ? ` (retry ${retryCount}/${WATCHDOG_MAX_RETRIES})` : ""}
        </span>
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/40" />
      {status}
    </span>
  );
}

function MiniSeverityBar({ counts }: { counts: SeverityCounts }) {
  return (
    <div className="w-[120px]">
      <BigSeverityBar counts={counts} height={11} />
      <SeverityLetterCounts counts={counts} className="mt-1" />
    </div>
  );
}

interface RunDelta {
  value: number;
  /** The run the delta compares with, when it is not the run right before. */
  skippedTo: number | null;
}

function DeltaCell({ delta }: { delta: RunDelta | null }) {
  if (delta === null) return <span className="text-muted-foreground">—</span>;
  const { value, skippedTo } = delta;
  return (
    <div className="font-mono text-[12px]">
      <span
        className={cn(
          "block",
          value === 0 && "text-muted-foreground",
          value > 0 && "text-severity-critical",
          value < 0 && "text-ink-700 dark:text-ink-200",
        )}
      >
        {value === 0 ? "±0" : `${value > 0 ? "▲" : "▼"} ${Math.abs(value)}`}
      </span>
      {skippedTo !== null && (
        <span className="block text-[10px] text-muted-foreground">vs #{skippedTo}</span>
      )}
    </div>
  );
}

type StatusFilter = "ALL" | "COMPLETED" | "RUNNING" | "FAILED";

function partialCoverageOf(run: DashboardRun): RunCoverage | null {
  return run.coverage && !run.coverage.complete ? run.coverage : null;
}

// A delta against a partial run would measure the domains it left out, not the fix.
function isComparable(run: DashboardRun): boolean {
  return run.status === "COMPLETED" && partialCoverageOf(run) === null;
}

// A delta against a run on another branch would measure the branch, not the fix.
// The main-branch runs are one line, also across a rename of the main branch.
function isSameLine(a: DashboardRun, b: DashboardRun): boolean {
  if (Boolean(a.offMain) !== Boolean(b.offMain)) return false;
  return !a.offMain || a.branch === b.branch;
}

function computeDeltas(runs: DashboardRun[]): Map<string, RunDelta | null> {
  const byProject = new Map<string, DashboardRun[]>();
  for (const run of runs) {
    const list = byProject.get(run.project.id) ?? [];
    list.push(run);
    byProject.set(run.project.id, list);
  }
  for (const list of byProject.values()) {
    list.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }

  const deltaMap = new Map<string, RunDelta | null>();
  for (const run of runs) {
    if (!isComparable(run)) {
      deltaMap.set(run.id, null);
      continue;
    }
    const projectRuns = byProject.get(run.project.id) ?? [];
    const idx = projectRuns.findIndex((r) => r.id === run.id);
    const previous = projectRuns
      .slice(0, idx)
      .filter((r) => isComparable(r) && isSameLine(r, run))
      .pop();
    deltaMap.set(
      run.id,
      previous
        ? {
            value: run.findingCount - previous.findingCount,
            skippedTo: previous.id === projectRuns[idx - 1].id ? null : previous.runNumber,
          }
        : null,
    );
  }
  return deltaMap;
}

export function RecentRuns({
  runs,
  statusCounts,
  allProjects,
}: {
  runs: DashboardRun[];
  statusCounts: { COMPLETED: number; RUNNING: number; FAILED: number };
  allProjects: Array<{ id: string; name: string }>;
}) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [projectFilter, setProjectFilter] = useState<string>("ALL");

  const totalRuns = statusCounts.COMPLETED + statusCounts.RUNNING + statusCounts.FAILED;

  const filtered = useMemo(() => {
    let result = runs;
    if (statusFilter !== "ALL") result = result.filter((r) => r.status === statusFilter);
    if (projectFilter !== "ALL") result = result.filter((r) => r.project.id === projectFilter);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      result = result.filter((r) => r.project.name.toLowerCase().includes(q));
    }
    return result;
  }, [runs, statusFilter, projectFilter, search]);

  const deltas = useMemo(() => computeDeltas(runs), [runs]);

  if (runs.length === 0) {
    return (
      <div className="rounded-[12px] border border-dashed p-10 text-center">
        <p className="font-mono text-[12px] text-muted-foreground">
          No audit runs yet — trigger your first audit from a project.
        </p>
      </div>
    );
  }

  const statusTabs: { key: StatusFilter; label: string; count: number }[] = [
    { key: "ALL", label: "All", count: totalRuns },
    { key: "COMPLETED", label: "Complete", count: statusCounts.COMPLETED },
    { key: "RUNNING", label: "Running", count: statusCounts.RUNNING },
    { key: "FAILED", label: "Failed", count: statusCounts.FAILED },
  ];

  return (
    <div className="space-y-4">
      {/* Filter bar */}
      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Filter runs by project name"
            placeholder="Filter by project name…"
            className="h-9 w-full rounded-[7px] border border-input bg-transparent pl-9 pr-3 font-mono text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-0"
          />
        </div>
        <div className="flex items-center gap-2">
          {/* Status tabs */}
          <div className="flex h-9 items-center rounded-[7px] border bg-muted/20 p-0.5">
            {statusTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                aria-pressed={statusFilter === tab.key}
                onClick={() => setStatusFilter(tab.key)}
                className={cn(
                  "flex h-full items-center gap-1 rounded-[5px] px-2.5 font-mono text-[11px] transition-colors",
                  statusFilter === tab.key
                    ? "bg-amber-500 text-ink-1000"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {/* The space keeps "Complete 3" apart in the button's name. */}
                {tab.label}{" "}
                <span
                  className={cn(
                    "text-[10px] tabular-nums",
                    statusFilter === tab.key ? "text-ink-1000/70" : "text-muted-foreground",
                  )}
                >
                  {tab.count}
                </span>
              </button>
            ))}
          </div>
          {/* Project dropdown */}
          {allProjects.length > 1 && (
            <div className="relative">
              <Folder className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <select
                aria-label="Project"
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
                className="h-9 appearance-none rounded-[7px] border border-input bg-card pl-9 pr-8 font-mono text-[11px] text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="ALL">Any project ({allProjects.length})</option>
                {allProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            </div>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="rounded-[12px] border bg-card">
        {/* Table header */}
        <div className="flex items-center justify-between border-b px-5 py-3">
          <span className="font-mono text-[11px] text-muted-foreground">
            Runs{" "}
            <span className="text-foreground">
              {filtered.length} of {runs.length}
            </span>
            {" "}· click any row to open the run
          </span>
          <span className="font-mono text-[11px] text-muted-foreground">
            Sort: newest first ▾
          </span>
        </div>

        {/* Column headers */}
        <div className="grid items-center border-b px-5 py-2 font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground"
          style={{ gridTemplateColumns: "1fr 110px 60px 54px 90px 130px 70px 90px 28px" }}>
          <span>Project · Run</span>
          <span>Status</span>
          <span>Grade</span>
          <span>Score</span>
          <span>Findings</span>
          <span>Severity Mix</span>
          <span>Δ vs Prev</span>
          <span>Duration</span>
          <span />
        </div>

        {/* Rows */}
        {filtered.length === 0 ? (
          <div
            role="status"
            className="px-5 py-10 text-center font-mono text-[12px] text-muted-foreground"
          >
            No runs match the current filter.
          </div>
        ) : (
          <div>
            {filtered.map((run) => {
              const isComplete = run.status === "COMPLETED";
              const isFailed = run.status === "FAILED";
              const isRunning = ["RUNNING", "PARSING"].includes(run.status);
              const partialCoverage = partialCoverageOf(run);
              const hasGrade = isComplete && partialCoverage === null;
              const sevCounts: SeverityCounts = {
                CRITICAL: run.severityCounts.CRITICAL,
                HIGH: run.severityCounts.HIGH,
                MEDIUM: run.severityCounts.MEDIUM,
                LOW: run.severityCounts.LOW,
                INFO: run.severityCounts.INFO,
              };
              const delta = deltas.get(run.id) ?? null;
              const source = [runSourceLabel(run), run.offMain ? OFF_MAIN_SHORT_NOTE : null]
                .filter(Boolean)
                .join(" · ");

              return (
                <Link
                  key={run.id}
                  href={`/projects/${run.project.slug}/runs/${run.slug}`}
                  className="group block border-b last:border-b-0 transition-colors hover:bg-muted/30"
                >
                  <div
                    className="grid items-center px-5 py-3"
                    style={{
                      gridTemplateColumns:
                        "1fr 110px 60px 54px 90px 130px 70px 90px 28px",
                    }}
                  >
                    {/* Project · Run */}
                    <div className="min-w-0 pr-3">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-foreground">
                          {run.project.name}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                          #{run.runNumber}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                        {formatRunDate(run.createdAt)}
                      </div>
                      {source && (
                        <div
                          className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground"
                          title={source}
                        >
                          {source}
                        </div>
                      )}
                      {isFailed && run.errorMessage && (
                        <div className="mt-1 font-mono text-[10px] text-severity-critical">
                          {run.errorMessage.slice(0, 60)}
                          {run.errorMessage.length > 60 ? "…" : ""} · retry available
                        </div>
                      )}
                    </div>

                    {/* Status */}
                    <StatusCell status={run.status} retryCount={run.retryCount} />

                    {/* Grade */}
                    <div>
                      {hasGrade ? (
                        <div className="flex items-center gap-1.5">
                          <GradePill grade={run.overallGrade} size="sm" />
                          <EffortBadge effort={run.overallCleanupEffort} size="sm" />
                        </div>
                      ) : (
                        <span className="font-mono text-[12px] text-muted-foreground">—</span>
                      )}
                    </div>

                    {/* Score */}
                    <div>
                      {hasGrade && run.score !== null ? (
                        <span className="font-mono text-[13px] font-semibold tabular-nums text-foreground">
                          {run.score}
                        </span>
                      ) : (
                        <span className="font-mono text-[12px] text-muted-foreground">—</span>
                      )}
                    </div>

                    {/* Findings */}
                    <div>
                      {partialCoverage && run.findingCount === 0 ? (
                        // A 0 here would read as a clean audit.
                        <span className="font-mono text-[12px] text-muted-foreground">—</span>
                      ) : isComplete || (isRunning && run.findingCount > 0) ? (
                        <div>
                          <span className="font-mono text-[13px] font-semibold tabular-nums text-foreground">
                            {run.findingCount}
                          </span>
                          {run.severityCounts.CRITICAL > 0 && (
                            <div className="font-mono text-[10px] text-severity-critical">
                              {run.severityCounts.CRITICAL} crit
                            </div>
                          )}
                        </div>
                      ) : isFailed ? (
                        <span className="font-mono text-[11px] text-muted-foreground">no data</span>
                      ) : (
                        <span className="font-mono text-[11px] text-amber-700 dark:text-amber-400">•• live</span>
                      )}
                    </div>

                    {/* Severity Mix */}
                    <div>
                      {(isComplete && run.findingCount > 0) ||
                      (isRunning && run.findingCount > 0) ? (
                        <MiniSeverityBar counts={sevCounts} />
                      ) : (
                        <span className="font-mono text-[11px] text-muted-foreground">—</span>
                      )}
                    </div>

                    {/* Δ vs Prev */}
                    <DeltaCell delta={delta} />

                    {/* Duration */}
                    <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatDuration(run.durationMs)}
                    </div>

                    {/* Action icon */}
                    <div className="flex items-center justify-end">
                      {isFailed ? (
                        <RotateCcw className="h-3.5 w-3.5 text-muted-foreground/50 group-hover:text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/50 group-hover:text-muted-foreground" />
                      )}
                    </div>
                  </div>
                  {/* No links in it: the row is one link. */}
                  <CoverageNotice
                    coverage={partialCoverage}
                    className="gap-1.5 rounded-none border-0 bg-transparent px-5 pb-3 pt-0 text-xs dark:bg-transparent"
                  />
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
