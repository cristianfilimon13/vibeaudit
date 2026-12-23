"use client";

import Link from "next/link";
import { useActiveRuns } from "@/components/active-runs/active-runs-context";
import { statusLabel } from "@/lib/audit/run-statuses";

export function GlobalRunningIndicator() {
  const { runs } = useActiveRuns();
  if (runs.length === 0) return null;

  const single = runs.length === 1;
  const href = single
    ? `/projects/${runs[0].projectSlug}/runs/${runs[0].slug}`
    : "/dashboard";
  const tooltip = single ? statusLabel(runs[0].status) : `${runs.length} audits running`;

  return (
    <Link
      href={href}
      aria-label={tooltip}
      title={tooltip}
      className="relative mx-1 flex h-11 w-12 items-center justify-center rounded-[6px] text-amber-300 transition-colors hover:bg-ink-900 hover:text-amber-200"
    >
      <span className="relative inline-flex h-3 w-3 items-center justify-center">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-400" />
      </span>
      {!single && (
        <span className="ml-1 font-mono text-[10px] font-semibold text-amber-300">
          {runs.length}
        </span>
      )}
    </Link>
  );
}
