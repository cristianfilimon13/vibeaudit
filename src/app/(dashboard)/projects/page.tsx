"use client";

import { Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import { useApiList } from "@/hooks/use-api-list";
import { Button } from "@/components/ui/button";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import {
  RedesignProjectCard,
  type RedesignProjectCardData,
} from "@/components/redesign/projects/project-card";
import { AddProjectCard } from "@/components/redesign/projects/add-project-card";
import { ProjectsToolbar } from "@/components/redesign/projects/projects-toolbar";
import { ProjectsTable } from "@/components/redesign/projects/projects-table";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import type { CleanupEffort } from "@/lib/findings/grade";
import { SeverityBreakdown } from "@/components/redesign/primitives/severity-breakdown";
import { aggregateSeverityCounts } from "@/lib/redesign/aggregate-severity";
import { useSidebar } from "@/components/redesign";
import type { SeverityCounts } from "@/lib/redesign/severity";

interface ProjectListItem {
  id: string;
  slug: string;
  name: string;
  repoPath: string;
  branch: string;
  description: string | null;
  // Of the run the numbers come from. Null without a completed run.
  coverage?: RunCoverage | null;
  // Null, with the effort and the score, when that run is partial.
  overallGrade: string | null;
  overallCleanupEffort?: CleanupEffort | null;
  score: number | null;
  latestRunStatus: string | null;
  lastCompletedAt: string | null;
  findingCount: number;
  severityCounts: SeverityCounts | null;
  runsCount: number;
  // Completed runs, but none on the main branch. Missing means false.
  hasOnlyOffMainRuns?: boolean;
  auditRuns: {
    id: string;
    status: string;
    createdAt: string;
    completedAt: string | null;
    results: {
      id: string;
    }[];
  }[];
}

function formatMostRecentAudit(projects: ProjectListItem[]): string {
  let mostRecent = 0;
  for (const project of projects) {
    const stamp = project.lastCompletedAt;
    if (!stamp) continue;
    const ts = new Date(stamp).getTime();
    if (Number.isFinite(ts) && ts > mostRecent) mostRecent = ts;
  }
  if (mostRecent === 0) return "—";
  const diffMs = Date.now() - mostRecent;
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

function ProjectsSkeleton() {
  return (
    <LoadingSkeleton label="Loading projects" className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
      {[1, 2, 3].map((i) => (
        <div
          key={i}
          className="h-32 animate-pulse rounded-lg border bg-muted"
        />
      ))}
    </LoadingSkeleton>
  );
}

interface ListNotice {
  message: string;
  action?: { label: string; onClick: () => void };
  isError?: boolean;
}

function NoticeAction({ action }: { action: ListNotice["action"] }) {
  if (!action) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="font-sans text-foreground"
      onClick={action.onClick}
    >
      {action.label}
    </Button>
  );
}

function CardsNotice({ notice }: { notice: ListNotice }) {
  return (
    <div className="flex h-full min-h-[220px] flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed bg-muted/20 p-6 text-center">
      <p
        role={notice.isError ? "alert" : undefined}
        className="text-sm text-ink-700 dark:text-ink-300"
      >
        {notice.message}
      </p>
      <NoticeAction action={notice.action} />
    </div>
  );
}

function TableNotice({ notice }: { notice: ListNotice }) {
  return (
    <div className="flex flex-col items-center gap-3">
      <p role={notice.isError ? "alert" : undefined}>{notice.message}</p>
      <NoticeAction action={notice.action} />
    </div>
  );
}

type ProjectsView = "cards" | "table";

const viewStorageKey = "vibeaudit:projects:view";
const viewStorageEvent = "vibeaudit:projects:view:change";

function subscribeToViewStore(callback: () => void) {
  window.addEventListener(viewStorageEvent, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(viewStorageEvent, callback);
    window.removeEventListener("storage", callback);
  };
}

function getViewSnapshot(): ProjectsView {
  return window.localStorage.getItem(viewStorageKey) === "table" ? "table" : "cards";
}

// The server has no stored view. React hydrates with this value, then
// re-renders with the stored one, so the toolbar never mismatches.
function getViewServerSnapshot(): ProjectsView {
  return "cards";
}

// Writes the toolbar search into the URL without a navigation or a new history
// entry. Next.js syncs a native replaceState into useSearchParams.
function writeSearchToUrl(value: string) {
  const url = new URL(window.location.href);
  if (value.trim()) url.searchParams.set("search", value);
  else url.searchParams.delete("search");
  window.history.replaceState(null, "", url);
}

export default function ProjectsPage() {
  return (
    <Suspense fallback={<ProjectsSkeleton />}>
      <ProjectsPageContent />
    </Suspense>
  );
}

function ProjectsPageContent() {
  const { setContext } = useSidebar();
  const searchParams = useSearchParams();
  // The URL is the source of the search: a link or the sidebar can set it.
  const search = searchParams.get("search") ?? "";
  // The input keeps its own value so typing stays responsive while the router
  // applies the URL change in a transition. A URL change from elsewhere (the
  // sidebar search, back/forward) resets it.
  const [searchInput, setSearchInput] = useState(search);
  const [syncedSearch, setSyncedSearch] = useState(search);
  if (search !== syncedSearch) {
    setSyncedSearch(search);
    setSearchInput(search);
  }
  const hasSearch = search.trim() !== "";
  const view = useSyncExternalStore(
    subscribeToViewStore,
    getViewSnapshot,
    getViewServerSnapshot
  );

  useEffect(() => {
    setContext({ kind: null });
    return () => setContext({ kind: null });
  }, [setContext]);

  const params = useMemo(
    () => (search ? { search } : undefined),
    [search]
  );

  const { data: projects, loading, error, refresh } = useApiList<ProjectListItem>(
    "/api/projects",
    { params, debounceMs: 300 }
  );

  const mappedProjects = useMemo<RedesignProjectCardData[]>(() => {
    return projects.map((project) => ({
      id: project.id,
      slug: project.slug,
      name: project.name,
      repoPath: project.repoPath,
      branch: project.branch,
      coverage: project.coverage ?? null,
      grade: project.overallGrade,
      cleanupEffort: project.overallCleanupEffort ?? null,
      score: project.score,
      status: project.latestRunStatus,
      findingCount: project.findingCount,
      severityCounts: project.severityCounts ?? {},
      runsCount: project.runsCount ?? 0,
      lastCompletedAt: project.lastCompletedAt,
      isNew: !project.latestRunStatus,
      hasOnlyOffMainRuns: project.hasOnlyOffMainRuns,
    }));
  }, [projects]);

  // A failed request shows no rows: the data still in the hook belongs to the
  // previous search.
  const visibleProjects = error ? [] : mappedProjects;

  const aggregate = aggregateSeverityCounts(
    visibleProjects.map((project) => project.severityCounts)
  );

  const newCount = visibleProjects.filter((p) => p.isNew).length;
  const lastAuditAgo = formatMostRecentAudit(error ? [] : projects);
  const metaLine = `${visibleProjects.length} project${visibleProjects.length === 1 ? "" : "s"} · ${newCount} new · last audit ${lastAuditAgo}`;

  const totalFindings = (aggregate.critical ?? 0) + (aggregate.high ?? 0) + (aggregate.medium ?? 0) + (aggregate.low ?? 0) + (aggregate.info ?? 0);
  const auditedCount = visibleProjects.filter((p) => !p.isNew).length;

  function updateView(next: ProjectsView) {
    window.localStorage.setItem(viewStorageKey, next);
    window.dispatchEvent(new Event(viewStorageEvent));
  }

  function updateSearch(value: string) {
    setSearchInput(value);
    writeSearchToUrl(value);
  }

  const notice: ListNotice | null = error
    ? {
        message: "Couldn't load projects.",
        action: { label: "Retry", onClick: () => void refresh() },
        isError: true,
      }
    : visibleProjects.length > 0
      ? null
      : hasSearch
        ? {
            message: "No projects match this search.",
            action: { label: "Clear search", onClick: () => updateSearch("") },
          }
        : { message: "No projects yet — add your first to start auditing." };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight-2">Projects</h1>
        {/* While a list loads, the data in the hook belongs to the previous
            search: no count and no severity summary from it. */}
        {!loading && !error && (
          <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
            {metaLine}
          </p>
        )}
      </div>

      {!loading && visibleProjects.length > 0 && (
        <section className="rounded-[12px] border bg-card p-5">
          <div className="mb-3 flex items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight-2">All projects · last runs</h2>
            {auditedCount > 0 && (
              <span className="font-mono text-[11px] text-muted-foreground">
                {totalFindings} findings across {auditedCount} project{auditedCount === 1 ? "" : "s"}
              </span>
            )}
          </div>
          <SeverityBreakdown counts={aggregate} />
        </section>
      )}
      {/* The toolbar stays mounted while a search loads, so the input keeps focus. */}
      <ProjectsToolbar
        search={searchInput}
        onSearch={updateSearch}
        view={view}
        onView={updateView}
        visible={visibleProjects.length}
        total={visibleProjects.length}
      />
      {loading ? (
        <ProjectsSkeleton />
      ) : view === "cards" ? (
        <div className="grid auto-rows-fr gap-4 [grid-template-columns:repeat(auto-fill,minmax(340px,1fr))]">
          {visibleProjects.map((project) => (
            <RedesignProjectCard key={project.id} project={project} />
          ))}
          {notice && <CardsNotice notice={notice} />}
          <AddProjectCard />
        </div>
      ) : (
        <ProjectsTable
          projects={visibleProjects}
          emptyState={notice && <TableNotice notice={notice} />}
        />
      )}
    </div>
  );
}
