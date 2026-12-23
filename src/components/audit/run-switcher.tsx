"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { coverageMessage, type RunCoverage } from "@/lib/audit/coverage-message";
import { OFF_MAIN_SHORT_NOTE, runSourceLabel } from "@/lib/audit/run-source-label";
import { useProjectRoute } from "@/components/routing/project-route-provider";

interface RunOption {
  id: string;
  slug: string | null;
  status: string;
  overallGrade: string | null;
  coverage?: RunCoverage | null;
  createdAt: string;
  completedAt: string | null;
  branch?: string | null;
  headSha?: string | null;
  offMain?: boolean;
}

function formatRunLabel(run: RunOption): string {
  const date = new Date(run.completedAt ?? run.createdAt);
  const when = Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  // A partial run has no grade: how much of it was audited stands in its place.
  const verdict = (run.coverage && coverageMessage(run.coverage)) || run.overallGrade;
  const source = runSourceLabel(run);
  return `${when}${verdict ? ` · ${verdict}` : ""}${source ? ` · ${source}` : ""}${
    run.offMain ? ` · ${OFF_MAIN_SHORT_NOTE}` : ""
  }`;
}

/**
 * Lets the user jump between this project's runs (date, grade or coverage,
 * branch@sha) without leaving the report. Reuses GET /api/projects/[id]/runs.
 */
export function RunSwitcher({
  projectId,
  currentRunId,
}: {
  projectId: string;
  currentRunId: string;
}) {
  const router = useRouter();
  const { projectSlug, resolveRunSlug } = useProjectRoute();
  const [runs, setRuns] = useState<RunOption[]>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await fetch(`/api/projects/${projectId}/runs?limit=50`);
      if (!res.ok) return;
      const json = await res.json();
      if (!cancelled) {
        setRuns(Array.isArray(json.data) ? (json.data as RunOption[]) : []);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (runs.length <= 1) return null;

  return (
    <Select
      value={currentRunId}
      onValueChange={(id) => {
        if (id === currentRunId) return;
        const runSlug = resolveRunSlug(id);
        if (runSlug) router.push(`/projects/${projectSlug}/runs/${runSlug}`);
      }}
    >
      <SelectTrigger className="h-8 w-[220px] text-xs" aria-label="Switch run">
        <SelectValue placeholder="Switch run / view old reports" />
      </SelectTrigger>
      <SelectContent>
        {runs.map((run) => (
          <SelectItem key={run.id} value={run.id} className="text-xs">
            {formatRunLabel(run)}
            {run.id === currentRunId ? " (current)" : ""}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
