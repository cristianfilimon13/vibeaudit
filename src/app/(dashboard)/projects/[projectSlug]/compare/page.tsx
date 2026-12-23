"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeftRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RunCard, type RunCardData } from "@/components/redesign/primitives/run-card";
import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";
import { DisabledReason } from "@/components/redesign/primitives/disabled-reason";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { runSourceLabel } from "@/lib/audit/run-source-label";
import { compareUnavailableReason } from "@/lib/redesign/compare-availability";
import type { SidebarAuditItem } from "@/lib/redesign/sidebar-types";
import { useSidebar } from "@/components/redesign";
import { useProjectRoute } from "@/components/routing/project-route-provider";

interface RunListItem {
  id: string;
  slug: string | null;
  status: string;
  overallGrade: string | null;
  // The score and the findings the grade comes from. A partial run has no score.
  score: number | null;
  findingCount: number | null;
  coverage: RunCoverage | null;
  createdAt: string;
  completedAt: string | null;
  branch?: string | null;
  headSha?: string | null;
  offMain?: boolean;
  _count: { results: number };
}

export default function ComparePickPage() {
  const { projectId, projectSlug } = useProjectRoute();
  const router = useRouter();
  const { setContext } = useSidebar();
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [runA, setRunA] = useState<string | null>(null);
  const [runB, setRunB] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    // Compare picker intentionally lists only the 20 most recent COMPLETED runs
    // (first cursor page, createdAt DESC) — comparing against an old run isn't a
    // use case, so we don't follow `nextCursor`. The server filters the status: a
    // page of every status can hold 20 FAILED runs and hide the COMPLETED ones.
    // So fewer than 2 runs here means the project has fewer than 2 COMPLETED runs.
    // `data` is the cursor page's items array.
    fetch(`/api/projects/${projectId}/runs?status=COMPLETED&limit=20`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const completed: RunListItem[] = data?.data ?? [];
        setRuns(completed);
        setRunA(completed[0]?.id ?? null);
        setRunB(completed[1]?.id ?? null);
        // A failed fetch does not mean "no audits": the picker then gives no reason.
        setLoaded(data !== null);
      });
  }, [projectId]);

  useEffect(() => {
    setContext({
      kind: "audits",
      items: runs.slice(0, 8).map((run, index) => toSidebarRun(projectSlug, run, index)),
      currentRunId: runA ?? undefined,
    });
    return () => setContext({ kind: null });
  }, [projectSlug, runA, runs, setContext]);

  const canCompare = Boolean(runA && runB && runA !== runB);
  const runANumber = runA ? runs.findIndex((r) => r.id === runA) + 1 : 0;
  const runBNumber = runB ? runs.findIndex((r) => r.id === runB) + 1 : 0;
  const runASlug = runs.find((r) => r.id === runA)?.slug ?? null;
  const runBSlug = runs.find((r) => r.id === runB)?.slug ?? null;
  const unavailableReason = loaded ? compareUnavailableReason(runs.length) : null;

  function applyPreset(kind: "previous" | "three" | "first") {
    if (runs.length < 2) return;
    setRunA(runs[0].id);
    setRunB(
      kind === "previous"
        ? runs[1]?.id ?? null
        : kind === "three"
          ? runs[3]?.id ?? runs.at(-1)?.id ?? null
          : runs.at(-1)?.id ?? null
    );
  }

  const ctaLabel = canCompare
    ? `Compare run #${runANumber} vs run #${runBNumber}`
    : !runA
      ? "Pick run A"
      : !runB
        ? "Pick run B"
        : "Compare selected runs";

  return (
    <div className="space-y-6 pb-20">
      <div>
        <BreadcrumbCrumb>Step 1 of 2 · Select what to compare</BreadcrumbCrumb>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Compare audits</h1>
        <p className="mt-1 font-mono text-[11px] text-muted-foreground">
          Pick two runs — we&apos;ll show what changed, domain by domain.
        </p>
      </div>
      <div className="mx-auto max-w-[1100px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
            Quick:
          </span>
          <Button size="sm" variant="outline" onClick={() => applyPreset("previous")}>
            Latest vs previous
          </Button>
          <Button size="sm" variant="outline" onClick={() => applyPreset("three")}>
            Latest vs 3 ago
          </Button>
          <Button size="sm" variant="outline" onClick={() => applyPreset("first")}>
            Latest vs first
          </Button>
        </div>
        <div className="mt-5 grid gap-5 lg:grid-cols-[1fr_auto_1fr]">
          <RunColumn
            title="A — Newer"
            runs={runs}
            selected={runA}
            onSelect={setRunA}
            marker="A"
          />
          <div className="flex flex-col items-center justify-center gap-2 self-start pt-10">
            <button
              type="button"
              aria-label="Swap runs"
              onClick={() => {
                setRunA(runB);
                setRunB(runA);
              }}
              className="inline-flex h-11 w-11 items-center justify-center rounded-full border bg-card text-muted-foreground transition-colors hover:border-amber-500"
            >
              <ArrowLeftRight className="h-4 w-4" />
            </button>
            <span className="font-mono text-[10px] text-muted-foreground">swap</span>
          </div>
          <RunColumn
            title="B — Baseline"
            runs={runs}
            selected={runB}
            onSelect={setRunB}
            marker="B"
          />
        </div>
      </div>
      <div className="fixed bottom-4 right-4 z-30 rounded-[10px] border bg-background/95 p-2 shadow-[var(--e-hero-card)] backdrop-blur">
        {unavailableReason ? (
          <DisabledReason reason={unavailableReason}>
            <Button type="button" aria-disabled="true" className="cursor-not-allowed opacity-50">
              {ctaLabel}
            </Button>
          </DisabledReason>
        ) : (
          <Button
            disabled={!canCompare || !runASlug || !runBSlug}
            onClick={() =>
              runASlug &&
              runBSlug &&
              router.push(`/projects/${projectSlug}/compare/${runASlug}/${runBSlug}`)
            }
          >
            {ctaLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

function RunColumn({
  title,
  runs,
  selected,
  onSelect,
  marker,
}: {
  title: string;
  runs: RunListItem[];
  selected: string | null;
  onSelect: (id: string) => void;
  marker: "A" | "B";
}) {
  return (
    <section className="space-y-3">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-semibold">{title}</h2>
        <span className="font-mono text-[10.5px] text-muted-foreground">pick a run</span>
      </div>
      <div className="space-y-1.5">
        {runs.slice(0, 8).map((run, index) => (
          <RunCard
            key={run.id}
            selected={selected === run.id}
            onSelect={() => onSelect(run.id)}
            run={toRunCard(run, index)}
            marker={marker}
          />
        ))}
      </div>
    </section>
  );
}

function toRunCard(run: RunListItem, index: number): RunCardData {
  return {
    id: run.id,
    runNumber: index + 1,
    date: run.createdAt,
    coverage: run.coverage,
    grade: run.overallGrade,
    score: run.score,
    findings: run.findingCount,
    current: index === 0,
    source: runSourceLabel(run),
    offMain: run.offMain,
  };
}

function toSidebarRun(projectSlug: string, run: RunListItem, index: number): SidebarAuditItem {
  return {
    id: run.id,
    runNumber: index + 1,
    coverage: run.coverage,
    grade: run.overallGrade,
    cleanupEffort: null,
    score: run.score,
    date: run.createdAt,
    href: run.slug ? `/projects/${projectSlug}/runs/${run.slug}` : "#",
    current: index === 0,
  };
}
