"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { StatsCards, type DashboardStats } from "@/components/dashboard/stats-cards";
import { RecentRuns, type DashboardRun } from "@/components/dashboard/recent-runs";
import { FormAlert } from "@/components/ui/form-alert";
import { GradeHeadline } from "@/components/redesign/primitives/grade-headline";

interface DashboardData {
  stats: DashboardStats;
  recentRuns: DashboardRun[];
  statusCounts: { COMPLETED: number; RUNNING: number; FAILED: number };
  allProjects: Array<{ id: string; name: string }>;
}

export default function DashboardPage() {
  const router = useRouter();
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    fetch("/api/dashboard")
      .then((res) => {
        if (!res.ok) throw new Error("Failed to load dashboard");
        return res.json();
      })
      .then((json) => setData(json))
      .catch(() => setError(true))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="space-y-6">
        <h1 className="sr-only">Dashboard</h1>
        <div role="status" aria-label="Loading dashboard" className="space-y-6">
          <div className="grid gap-4 md:grid-cols-3">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                aria-hidden="true"
                className="h-40 animate-pulse rounded-[12px] border bg-muted"
              />
            ))}
          </div>
          <div
            aria-hidden="true"
            className="h-64 animate-pulse rounded-[12px] border bg-muted"
          />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div>
        <h1 className="sr-only">Dashboard</h1>
        <FormAlert
          id="dashboard-load-error"
          className="rounded-[12px] border-destructive/50 p-8 text-center font-mono text-[12px]"
        >
          Failed to load dashboard — please refresh.
        </FormAlert>
      </div>
    );
  }

  if (!data) return null;

  if (data.stats.projects === 0) {
    router.replace("/projects/new");
    return null;
  }

  // The hero shows a project's name and grade, so a run on another branch is not it.
  const latestCompletedRun =
    data.recentRuns.find((run) => run.status === "COMPLETED" && !run.offMain) ?? null;

  return (
    <div className="space-y-6">
      <h1 className="sr-only">Dashboard</h1>
      {latestCompletedRun ? (
        <section className="rounded-[16px] border bg-card p-6">
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div className="space-y-1">
              <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                Latest check-up
              </p>
              <h2 className="text-2xl font-semibold tracking-tight">
                {latestCompletedRun.project.name}
              </h2>
            </div>
            <Link
              href={`/projects/${latestCompletedRun.project.slug}/runs/${latestCompletedRun.slug}`}
              className="inline-flex items-center gap-2 text-sm font-medium text-foreground hover:text-amber-600"
            >
              Open run
              <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
          <div className="mt-4">
            <GradeHeadline
              grade={latestCompletedRun.overallGrade}
              cleanupEffort={latestCompletedRun.overallCleanupEffort}
              counts={latestCompletedRun.severityCounts}
              runStatus="COMPLETED"
              coverage={latestCompletedRun.coverage}
              domainHref={(domain) =>
                `/projects/${latestCompletedRun.project.slug}/runs/${latestCompletedRun.slug}/domains/${domain.toLowerCase()}`
              }
            />
          </div>
        </section>
      ) : null}
      <StatsCards stats={data.stats} />
      <RecentRuns
        runs={data.recentRuns}
        statusCounts={data.statusCounts}
        allProjects={data.allProjects}
      />
    </div>
  );
}
