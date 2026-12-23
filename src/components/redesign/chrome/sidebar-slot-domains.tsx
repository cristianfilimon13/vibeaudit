"use client";

import Link from "next/link";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { compareDomainsWorstFirst } from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";
import type { SidebarDomainItem } from "@/lib/redesign/sidebar-types";

export function SidebarSlotDomains({
  items,
  activeDomainId,
}: {
  items?: SidebarDomainItem[];
  activeDomainId?: string;
}) {
  if (!items) return <SlotSkeleton rows={8} />;
  // A domain without a grade has no place in "worst first". The ones the run left
  // out come first, so the limit never cuts them; the ones not in the run come last.
  const graded = items.filter((item) => !item.notAudited && item.grade !== null);
  const sorted = [
    ...items.filter((item) => item.notAudited),
    ...graded.sort(compareDomainsWorstFirst),
    ...items.filter((item) => !item.notAudited && item.grade === null),
  ].slice(0, 16);

  return (
    <div className="space-y-1">
      {sorted.map((item) => {
        const active = item.id === activeDomainId;
        const content = (
          <span
            className={cn(
              "flex items-center gap-2 rounded-[7px] px-2 py-1.5 text-sm",
              active && "bg-amber-500/10 text-amber-400"
            )}
          >
            {!item.notAudited && (
              <span className="flex items-center gap-1.5">
                <GradePill grade={item.grade} size="sm" />
                <EffortBadge effort={item.cleanupEffort ?? null} size="sm" />
              </span>
            )}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.notAudited && (
              <span className="shrink-0 text-xs text-amber-300">Not audited</span>
            )}
            {/* A 0 next to "Not audited" would read as a clean domain. */}
            {(!item.notAudited || item.count > 0) && (
              <span className="font-mono text-[11px] text-ink-300">{item.count}</span>
            )}
          </span>
        );

        return item.href ? (
          <Link
            key={item.id}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className="block rounded-[7px] transition-colors hover:bg-ink-900"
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

export function SlotSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading" className="space-y-2">
      {Array.from({ length: rows }).map((_, index) => (
        <div
          key={index}
          aria-hidden="true"
          className="h-8 animate-pulse rounded-[7px] bg-ink-800/70"
        />
      ))}
    </div>
  );
}
