"use client";

import Link from "next/link";
import type { MouseEvent } from "react";
import { normalizeSeverity, severityLabel, type SeverityKey } from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";
import type { SidebarFindingItem } from "@/lib/redesign/sidebar-types";
import { SlotSkeleton } from "@/components/redesign/chrome/sidebar-slot-domains";
import { severityLetter } from "@/components/redesign/primitives/severity-breakdown";

const dotClass: Record<SeverityKey, string> = {
  info: "bg-severity-info",
  low: "bg-severity-low",
  medium: "bg-severity-medium",
  high: "bg-severity-high",
  critical: "bg-severity-critical",
};

export function SidebarSlotFindings({
  items,
  activeFindingId,
  onSelect,
}: {
  items?: SidebarFindingItem[];
  activeFindingId?: string;
  onSelect?: (findingId: string) => void;
}) {
  if (!items) return <SlotSkeleton rows={6} />;

  // A click that opens a new tab or window stays with the browser: this page
  // keeps its focus.
  function handleClick(event: MouseEvent<HTMLAnchorElement>, findingId: string) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    onSelect?.(findingId);
  }

  return (
    <div className="space-y-1">
      {items.map((item) => {
        const severity = normalizeSeverity(item.severity);
        const active = item.id === activeFindingId;
        // The dot is colour only. The letter is the sighted cue and the word
        // is the spoken one, so the dot and the letter stay out of the
        // accessible name.
        const content = (
          <span
            className={cn(
              "flex items-center gap-2 rounded-[7px] px-2 py-1.5 text-sm",
              active && "bg-amber-500/10 text-amber-400"
            )}
          >
            <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-full", dotClass[severity])} />
            <span aria-hidden="true" className="w-2.5 shrink-0 font-mono text-[10px] text-ink-300">
              {severityLetter[severity]}
            </span>
            <span className="min-w-0 flex-1 truncate">
              <span className="sr-only">{severityLabel(severity)}:</span>{" "}
              {item.title}
            </span>
          </span>
        );

        return item.href ? (
          <Link
            key={item.id}
            href={item.href}
            aria-current={active ? "page" : undefined}
            // The page scrolls to the finding itself, at the user's motion
            // setting, so Next does not scroll first.
            scroll={onSelect ? false : undefined}
            onClick={onSelect ? (event) => handleClick(event, item.id) : undefined}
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
