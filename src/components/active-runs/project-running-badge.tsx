"use client";

import { useActiveRuns } from "@/components/active-runs/active-runs-context";
import { statusLabel } from "@/lib/audit/run-statuses";
import { cn } from "@/lib/utils";

interface ProjectRunningBadgeProps {
  projectId: string;
  className?: string;
}

export function ProjectRunningBadge({ projectId, className }: ProjectRunningBadgeProps) {
  const { byProjectId } = useActiveRuns();
  const run = byProjectId.get(projectId);
  if (!run) return null;

  const title = statusLabel(run.status);

  return (
    <span
      role="status"
      aria-label={title}
      title={title}
      className={cn(
        "inline-flex h-2 w-2 shrink-0 rounded-full bg-amber-400",
        "shadow-[0_0_0_3px_rgba(251,191,36,0.18)]",
        "animate-pulse",
        className
      )}
    />
  );
}
