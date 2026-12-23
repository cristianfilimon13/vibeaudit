"use client";

import Link from "next/link";
import { ArrowRight, Loader2 } from "lucide-react";

import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import {
  DomainRowDot,
  type DomainRowDotGrade,
} from "@/components/redesign/primitives/domain-row-dot";
import { gradedCount } from "@/components/redesign/primitives/severity-breakdown";
import {
  SeverityMixBar,
  SeverityMixCount,
  SeverityMixFooter,
  SeverityMixHeader,
  severityMixColumns,
} from "@/components/redesign/primitives/severity-mix";
import type { CleanupEffort } from "@/lib/findings/grade";
import { infoCount, severityCount, type SeverityCounts } from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";

export interface DomainsTableRow {
  domain: string;
  label: string;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  severityCounts: SeverityCounts;
  /** A single-domain re-audit runs: the row keeps the previous result meanwhile. */
  reauditing?: boolean;
  /**
   * Why the domain has no grade. Set it only when its audit did not finish or
   * left no result: the row then shows the reason and no grade or effort.
   */
  notAudited?: string | null;
}

// The control in the domain cell stretches over the whole row: the row is its
// containing block (`relative` on the `<tr>`), so a click anywhere on the row
// hits it. The focus ring sits on the stretched pseudo-element, so it outlines
// the row and not only the label.
const ROW_CONTROL_CLASS =
  "block w-full truncate text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";

/**
 * The Domains table of the project page and the run page. One row per domain:
 * a severity bar on one shared scale, the count per severity and the grade.
 * The rows with `notAudited` come first: they are what the user must act on.
 * Inside the two groups the caller's order stays.
 *
 * A row is not a control itself: the control sits in the domain cell and its
 * hit area covers the row. `hrefFor` gives a row that navigates: the cell
 * holds a link, named by the domain label. A row with no href but with
 * `onOpen` selects: the cell holds a toggle button (`aria-pressed` follows
 * `selectedDomain`). `hrefFor` wins when it returns an href. A row with
 * neither is plain text.
 */
export function DomainsTable({
  rows,
  onOpen,
  hrefFor,
  selectedDomain,
  showEffort = false,
}: {
  rows: DomainsTableRow[];
  onOpen?: (domain: string) => void;
  hrefFor?: (domain: string) => string | undefined;
  selectedDomain?: string | null;
  showEffort?: boolean;
}) {
  // One scale for every row: the longest bar is the domain with the most graded findings.
  const gradedMax = Math.max(0, ...rows.map((row) => gradedCount(row.severityCounts)));
  const orderedRows = [
    ...rows.filter((row) => row.notAudited),
    ...rows.filter((row) => !row.notAudited),
  ];

  return (
    // The table reacts to its own width: below 620px the count columns
    // hide and the bar + total stay.
    <div className="@container">
      <table className="w-full table-fixed text-sm">
        <thead className="text-left font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
          <tr>
            <th className="w-[150px] pb-2.5 pl-1 pr-2 font-medium">Domain</th>
            <th className="pb-2.5 pr-2 font-medium">Graded findings</th>
            {severityMixColumns.map((column) => (
              <th
                key={column.severity}
                className={cn(
                  "pb-2.5 text-center font-medium @max-[620px]:hidden",
                  column.severity === "info"
                    ? "w-[52px] border-l border-dashed border-ink-300 dark:border-white/20"
                    : "w-11"
                )}
              >
                <SeverityMixHeader column={column} />
              </th>
            ))}
            <th className={cn("pb-2.5 text-center font-medium", showEffort ? "w-[76px]" : "w-12")}>
              Grade
            </th>
            <th className="w-7 pb-2.5">
              <span className="sr-only">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {orderedRows.map((row) => {
            const selected = row.domain === selectedDomain;
            const href = hrefFor?.(row.domain);
            const interactive = Boolean(href) || Boolean(onOpen);
            const notAudited = row.notAudited || null;
            // A domain that was not audited can still have static findings. Without
            // any, "No findings" and zeros would read as a clean result.
            const hasCounts =
              notAudited === null ||
              gradedCount(row.severityCounts) + infoCount(row.severityCounts) > 0;
            // The reason sits on a second line, so the cells stay on the first one.
            const cellClass = notAudited !== null && "align-top";
            const lineClass = notAudited !== null && "flex h-[46px] items-center";
            return (
              <tr
                key={row.domain}
                data-domain={row.domain}
                data-selected={selected || undefined}
                className={cn(
                  "group relative border-t transition-colors",
                  interactive &&
                    "cursor-pointer hover:bg-muted/40 has-[:focus-visible]:bg-muted/40",
                  selected && "bg-muted/40"
                )}
              >
                <td className={cn("h-[46px] pl-1 pr-2", cellClass)}>
                  <span className={cn("flex min-w-0 items-center gap-2", lineClass)}>
                    <DomainRowDot
                      grade={(row.grade?.charAt(0).toUpperCase() ?? null) as DomainRowDotGrade}
                    />
                    <span className="flex min-w-0 flex-col">
                      {href ? (
                        <Link href={href} className={ROW_CONTROL_CLASS}>
                          {row.label}
                        </Link>
                      ) : onOpen ? (
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() => onOpen(row.domain)}
                          className={ROW_CONTROL_CLASS}
                        >
                          {row.label}
                        </button>
                      ) : (
                        <span className="truncate">{row.label}</span>
                      )}
                      {row.reauditing && (
                        <span
                          className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground"
                          title="The previous result shows until the re-audit finishes."
                        >
                          <Loader2
                            aria-hidden="true"
                            className="h-2.5 w-2.5 shrink-0 motion-safe:animate-spin"
                          />
                          Re-auditing…
                          <span className="sr-only">
                            . The previous result shows until the re-audit finishes.
                          </span>
                        </span>
                      )}
                    </span>
                  </span>
                  {notAudited !== null && (
                    // As wide as the table, not as the domain column: the reason
                    // is a sentence, and it wraps under the whole row.
                    <p className="-mt-1.5 w-[calc(100cqw-1.5rem)] max-w-[72ch] break-words pb-3 pl-4 text-xs text-muted-foreground">
                      <span className="font-medium text-amber-700 dark:text-amber-300">
                        Not audited
                      </span>
                      {" · "}
                      <span>{notAudited}</span>
                    </p>
                  )}
                </td>
                <td className={cn("pr-2", cellClass)}>
                  <div className={cn(lineClass)}>
                    {hasCounts ? (
                      <SeverityMixBar
                        counts={row.severityCounts}
                        max={gradedMax}
                        className={cn(notAudited !== null && "w-full")}
                      />
                    ) : (
                      <NoValue label="No counts" />
                    )}
                  </div>
                </td>
                {severityMixColumns.map((column) => (
                  <td
                    key={column.severity}
                    className={cn(
                      "text-center font-mono text-[12.5px] @max-[620px]:hidden",
                      column.severity === "info" &&
                        "border-l border-dashed border-ink-300 dark:border-white/20",
                      cellClass
                    )}
                  >
                    {hasCounts && (
                      <div className={cn(lineClass, "justify-center")}>
                        <SeverityMixCount
                          count={severityCount(row.severityCounts, column.severity)}
                          strong={column.strong}
                        />
                      </div>
                    )}
                  </td>
                ))}
                <td className={cn("text-center", cellClass)}>
                  {notAudited !== null ? (
                    <div className={cn(lineClass, "justify-center")}>
                      <NoValue label="No grade" />
                    </div>
                  ) : (
                    <span className="inline-flex items-center gap-1 align-middle">
                      <GradePill grade={row.grade} size="sm" />
                      {showEffort && row.cleanupEffort && (
                        <EffortBadge effort={row.cleanupEffort} size="sm" />
                      )}
                    </span>
                  )}
                </td>
                <td className={cn("pl-1", cellClass)}>
                  {interactive && (
                    <div className={cn(lineClass)}>
                      <ArrowRight
                        aria-hidden="true"
                        className="h-4 w-4 text-muted-foreground/50 transition-[color,transform] duration-150 ease-out group-hover:text-foreground motion-safe:group-hover:translate-x-0.5"
                      />
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <SeverityMixFooter max={gradedMax} />
    </div>
  );
}

/** An empty cell of a domain that was not audited: a dash, and words for a screen reader. */
function NoValue({ label }: { label: string }) {
  return (
    <>
      <span aria-hidden="true" className="font-mono text-[12.5px] text-muted-foreground">
        —
      </span>
      <span className="sr-only">{label}</span>
    </>
  );
}
