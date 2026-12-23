"use client";

import Link from "next/link";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { formatRunDate } from "@/lib/redesign/format";
import { cn } from "@/lib/utils";
import type { SidebarAuditItem } from "@/lib/redesign/sidebar-types";
import { SlotSkeleton } from "@/components/redesign/chrome/sidebar-slot-domains";

export function SidebarSlotAudits({
  items,
  currentRunId,
}: {
  items?: SidebarAuditItem[];
  currentRunId?: string;
}) {
  if (!items) return <SlotSkeleton rows={6} />;

  return (
    <div className="space-y-1">
      {items.slice(0, 8).map((item) => {
        const active = item.current || item.id === currentRunId;
        // One current audit for a screen reader: the picked run when the page
        // passes one, else the flagged one. The compare page flags the latest
        // run and passes run A, so both look active. The links go to run
        // pages, not this page, so the value is `true`, not "page".
        const current = currentRunId ? item.id === currentRunId : Boolean(item.current);
        // A partial run has no grade and no score: the message stands in their place.
        const partialCoverage = item.coverage && !item.coverage.complete ? item.coverage : null;
        const content = (
          <div
            className={cn(
              "rounded-[7px] px-2 py-1.5 text-sm",
              active && "bg-amber-500/10"
            )}
          >
            <div className="flex items-center gap-2">
              {!partialCoverage && (
                <div className="flex items-center gap-1.5">
                  <GradePill grade={item.grade} size="sm" />
                  <EffortBadge effort={item.cleanupEffort ?? null} size="sm" />
                </div>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-[11px]">
                  {formatRunDate(item.date, item.runNumber)}
                </span>
                {!partialCoverage && item.score != null && (
                  <span className="block text-[11px] text-ink-300">
                    {item.score}/100
                  </span>
                )}
              </span>
              {active && (
                <span className="rounded-[4px] bg-amber-500 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-ink-1000">
                  NOW
                </span>
              )}
            </div>
            {/* The sidebar is dark in both themes, so the colors are fixed. No
                links in the message: the row is one link. */}
            <CoverageNotice
              coverage={partialCoverage}
              className="mt-1.5 gap-1.5 bg-amber-500/10 px-2 py-1.5 text-xs text-ink-100 [&>svg]:text-amber-300"
            />
          </div>
        );

        return item.href ? (
          <Link
            key={item.id}
            href={item.href}
            aria-current={current ? "true" : undefined}
            className="block"
          >
            {content}
          </Link>
        ) : (
          <div key={item.id}>{content}</div>
        );
      })}
    </div>
  );
}
