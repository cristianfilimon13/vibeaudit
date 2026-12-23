"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { isFromProject } from "@/lib/redesign/run-page-origin";
import { cn } from "@/lib/utils";

/**
 * The breadcrumb of a page inside a run (a domain, "All findings").
 * Opened from the project page: one link back to the project.
 * Opened from a run, or straight from a URL: project / run / current page.
 * Each crumb links where its label says.
 */
export function RunBreadcrumb({
  projectName,
  projectSlug,
  runSlug,
  runNumber,
  runDate,
  current,
  className,
}: {
  projectName: string;
  projectSlug: string;
  runSlug: string;
  runNumber: number | null | undefined;
  runDate: string;
  current: string;
  className?: string;
}) {
  const fromProject = isFromProject(useSearchParams());
  const projectHref = `/projects/${projectSlug}`;

  if (fromProject) {
    return (
      <nav
        aria-label="Breadcrumb"
        className={cn("font-mono text-[11px] text-muted-foreground", className)}
      >
        <Link href={projectHref} className="hover:text-foreground">
          <span aria-hidden="true">‹ </span>
          Back to {projectName}
        </Link>
      </nav>
    );
  }

  const runLabel = [runNumber != null ? `Run #${runNumber}` : "Run", runDate]
    .filter(Boolean)
    .join(" · ");

  return (
    <nav
      aria-label="Breadcrumb"
      className={cn(
        "flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground",
        className
      )}
    >
      <Link href={projectHref} className="hover:text-foreground">
        {projectName}
      </Link>
      <span aria-hidden="true" className="opacity-40">/</span>
      <Link href={`${projectHref}/runs/${runSlug}`} className="hover:text-foreground">
        {runLabel}
      </Link>
      <span aria-hidden="true" className="opacity-40">/</span>
      <span aria-current="page" className="text-foreground">
        {current}
      </span>
    </nav>
  );
}
