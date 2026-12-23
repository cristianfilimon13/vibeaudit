import type { CSSProperties } from "react";
import Link from "next/link";
import { ArrowRight, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  infoCount,
  severityCellsNoInfo,
  type SeverityCell,
  type SeverityCounts,
  type SeverityKey,
} from "@/lib/redesign/severity";

// Breakdown B: each count sits in the same column as its color segment.
// INFO has weight 0 in `src/lib/findings/grade.ts`, so it sits apart, after a
// dashed divider, and reads "not graded".

export const severityBgClass: Record<SeverityKey, string> = {
  info: "bg-severity-info",
  low: "bg-severity-low",
  medium: "bg-severity-medium",
  high: "bg-severity-high",
  critical: "bg-severity-critical",
};

// The column labels in a narrow block: "CRITICAL" does not fit a 64px column.
export const severityShortLabel: Record<SeverityKey, string> = {
  critical: "Crit",
  high: "High",
  medium: "Med",
  low: "Low",
  info: "Info",
};

// One letter per severity, for places too narrow for a word. Always paired
// with a spoken word (sr-only text or the bar's summary): the letter is the
// sighted cue that colour alone cannot give.
export const severityLetter: Record<SeverityKey, string> = {
  critical: "C",
  high: "H",
  medium: "M",
  low: "L",
  info: "I",
};

/**
 * The non-zero graded counts as a line of text, worst first: "C2 H3 M1". It is
 * the visible legend of a bar. It is `aria-hidden`: the bar already carries
 * the same counts as a sentence for screen readers.
 */
export function SeverityLetterCounts({
  counts,
  className,
}: {
  counts?: SeverityCounts;
  className?: string;
}) {
  const parts = severityCellsNoInfo(counts)
    .filter((cell) => cell.count > 0)
    .map((cell) => `${severityLetter[cell.severity]}${cell.count}`);
  if (parts.length === 0) return null;

  return (
    <span
      aria-hidden="true"
      className={cn(
        "block whitespace-nowrap font-mono text-[10px] leading-none text-muted-foreground",
        className
      )}
    >
      {parts.join(" ")}
    </span>
  );
}

export const INFO_HATCH_STYLE: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(-45deg, var(--severity-info) 0 3px, color-mix(in srgb, var(--severity-info) 35%, transparent) 3px 6px)",
};

// The track of a bar with no graded findings.
export const EMPTY_TRACK_CLASS = "bg-ink-100 dark:bg-white/[0.06]";

/** CRITICAL + HIGH + MEDIUM + LOW: the number every bar and total uses. */
export function gradedCount(counts: SeverityCounts | undefined) {
  return severityCellsNoInfo(counts).reduce((sum, cell) => sum + cell.count, 0);
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function joinWithOr(words: string[]) {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;
}

function screenReaderSummary(cells: SeverityCell[], info: number) {
  const parts = [
    ...cells.filter((cell) => cell.count > 0).map((cell) => plural(cell.count, `${cell.label.toLowerCase()} finding`)),
    ...(info > 0 ? [plural(info, "info finding")] : []),
  ];
  return parts.length > 0 ? parts.join(", ") : "No findings";
}

// Only the ends of the strip get the larger radius.
function edgeRadius(index: number, length: number, radius: "sm" | "lg") {
  const left = radius === "lg" ? "rounded-l-[4px]" : "rounded-l-[3px]";
  const right = radius === "lg" ? "rounded-r-[4px]" : "rounded-r-[3px]";
  return cn(index === 0 && left, index === length - 1 && right);
}

export interface SeverityBreakdownProps {
  counts?: SeverityCounts;
  /** Adds the "View all findings" row under the block. */
  footerHref?: string;
  /** The run the footer opens, for example "Run #3". */
  runLabel?: string;
  className?: string;
}

export function SeverityBreakdown({
  counts,
  footerHref,
  runLabel,
  className,
}: SeverityBreakdownProps) {
  const cells = severityCellsNoInfo(counts);
  const graded = cells.reduce((sum, cell) => sum + cell.count, 0);
  const present = cells.filter((cell) => cell.count > 0);
  const zero = graded > 0 ? cells.filter((cell) => cell.count === 0) : [];
  const info = infoCount(counts);

  return (
    // The layout follows the block's own width, not the viewport: with the
    // sidebar open, a 768px screen leaves a ~390px Section. Four columns plus
    // Info need 479px, so below 480px Info moves under the strip and the
    // column minimum drops to 64px.
    <div className={cn("@container", className)}>
      <span className="sr-only">{screenReaderSummary(cells, info)}</span>

      <div className="mb-3.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex items-baseline gap-2">
          <span className="text-2xl font-semibold tracking-[-0.02em] tabular-nums">{graded}</span>
          <span className="text-[13px] text-muted-foreground">
            {graded === 1 ? "graded finding" : "graded findings"}
            {info > 0 ? ` · ${info} info` : ""}
          </span>
        </div>
        {zero.length > 0 && (
          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
            <Check aria-hidden="true" className="h-3.5 w-3.5 text-severity-low" strokeWidth={2.25} />
            No {joinWithOr(zero.map((cell) => cell.label.toLowerCase()))} findings.
          </span>
        )}
      </div>

      <div aria-hidden="true" className="flex items-stretch gap-3.5 @max-[480px]:flex-col" data-testid="severity-breakdown">
        <div className="flex min-w-0 flex-1 gap-[3px]">
          {graded === 0 ? (
            <div className="flex flex-1 flex-col">
              <div className={cn("h-3.5 rounded-[4px]", EMPTY_TRACK_CLASS)} />
              <div className="mt-1.5 pt-2 text-[13px] text-muted-foreground">No graded findings.</div>
            </div>
          ) : (
            present.map((cell, index) => (
              <div
                key={cell.severity}
                className="flex min-w-[88px] flex-col @max-[480px]:min-w-[64px]"
                style={{ flexGrow: cell.count, flexBasis: 0 }}
                data-severity={cell.severity}
              >
                <div
                  className={cn(
                    "h-3.5 rounded-[2px]",
                    severityBgClass[cell.severity],
                    edgeRadius(index, present.length, "lg")
                  )}
                />
                <div className="mt-1.5 min-w-0 border-l border-border pb-0.5 pl-2 pt-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", severityBgClass[cell.severity])} />
                    <span className="truncate font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
                      <span className="@max-[480px]:hidden">{cell.label}</span>
                      <span className="@min-[480px]:hidden">{severityShortLabel[cell.severity]}</span>
                    </span>
                  </div>
                  <div className="mt-1 font-mono text-base font-semibold tabular-nums">{cell.count}</div>
                  <div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground">
                    {Math.round(cell.percentage)}%
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        {info > 0 && (
          <div
            className="flex w-[104px] shrink-0 flex-col border-l border-dashed border-ink-300 pl-3.5 @max-[480px]:w-auto @max-[480px]:border-l-0 @max-[480px]:pl-0 dark:border-white/20"
            data-severity="info"
          >
            <div className="h-3.5 rounded-[4px]" style={INFO_HATCH_STYLE} />
            <div className="mt-1.5 pb-0.5 pt-2">
              <div className="flex items-center gap-1.5">
                <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-severity-info" />
                <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
                  Info
                </span>
              </div>
              <div className="mt-1 font-mono text-base font-semibold tabular-nums">{info}</div>
              <div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground">not graded</div>
            </div>
          </div>
        )}
      </div>

      {footerHref && (
        // Bleeds through the Section's p-4, so the row runs the full width
        // under the body.
        <Link
          href={footerHref}
          className="group -mx-4 -mb-4 mt-4 flex items-center justify-between gap-3 rounded-b-[11px] border-t border-border px-[18px] py-[11px] text-[13px] font-medium transition-colors duration-150 ease-out hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {/* No count: the block counts OPEN + RESOLVED findings, but the
              findings page also lists fixed, accepted-risk and false-positive
              ones, so any number here would undercount it. */}
          <span>View all findings</span>
          {runLabel && (
            <span className="inline-flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
              {runLabel}
              <ArrowRight
                aria-hidden="true"
                className="h-[15px] w-[15px] text-foreground transition-transform duration-150 ease-out motion-safe:group-hover:translate-x-0.5"
              />
            </span>
          )}
        </Link>
      )}
    </div>
  );
}

/** The card form of B: no labels, each count right under its segment. */
export function SeverityMiniBreakdown({
  counts,
  className,
}: {
  counts?: SeverityCounts;
  className?: string;
}) {
  const cells = severityCellsNoInfo(counts);
  const graded = cells.reduce((sum, cell) => sum + cell.count, 0);
  const present = cells.filter((cell) => cell.count > 0);
  const info = infoCount(counts);

  return (
    <div className={className} data-testid="severity-mini-breakdown">
      <span className="sr-only">{screenReaderSummary(cells, info)}</span>
      <div className="mb-2 text-[13px]">
        <span className="font-mono font-semibold tabular-nums">{graded}</span>{" "}
        <span className="text-muted-foreground">
          graded{info > 0 ? ` · ${info} info` : ""}
        </span>
      </div>
      <div aria-hidden="true" className="flex gap-2.5">
        <div className="flex min-w-0 flex-1 gap-0.5">
          {graded === 0 ? (
            <div className={cn("h-2 flex-1 rounded-[3px]", EMPTY_TRACK_CLASS)} />
          ) : (
            present.map((cell, index) => (
              <div
                key={cell.severity}
                className="flex min-w-[30px] flex-col"
                style={{ flexGrow: cell.count, flexBasis: 0 }}
                title={`${cell.label}: ${cell.count}`}
                data-severity={cell.severity}
              >
                <div
                  className={cn(
                    "h-2 rounded-[2px]",
                    severityBgClass[cell.severity],
                    edgeRadius(index, present.length, "sm")
                  )}
                />
                <div className="mt-[5px] border-l border-border pl-[5px] pt-0.5">
                  <div className="whitespace-nowrap font-mono text-[10px] leading-none text-muted-foreground">
                    {severityShortLabel[cell.severity]}
                  </div>
                  <div className="mt-[3px] font-mono text-xs font-semibold leading-[1.15] tabular-nums">
                    {cell.count}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
        {info > 0 && (
          <div
            className="flex w-10 shrink-0 flex-col border-l border-dashed border-ink-300 pl-2.5 dark:border-white/20"
            title={`Info: ${info} · not graded`}
            data-severity="info"
          >
            <div className="h-2 rounded-[3px]" style={INFO_HATCH_STYLE} />
            <div className="mt-[5px] pt-0.5">
              <div className="whitespace-nowrap font-mono text-[10px] leading-none text-muted-foreground">
                {severityShortLabel.info}
              </div>
              <div className="mt-[3px] font-mono text-xs font-semibold leading-[1.15] text-muted-foreground tabular-nums">
                {info}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
