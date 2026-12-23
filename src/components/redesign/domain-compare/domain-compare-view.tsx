"use client";

import { useId, useState } from "react";
import {
  ArrowDownLeft, ArrowRight, Check, ChevronRight, CircleAlert, Clock3,
  GitCompareArrows, LoaderCircle, Plus, RotateCcw,
} from "lucide-react";
import { FindingTierBadge } from "@/components/findings/finding-tier-badge";
import { CodeDiffBlock } from "@/components/redesign/primitives/code-diff-block";
import { CompareSummaryTile } from "@/components/redesign/primitives/compare-summary-tile";
import { FindingRow } from "@/components/redesign/primitives/finding-row";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { formatResultDate, MovedMarkOrigin } from "@/components/redesign/primitives/moved-mark-origin";
import { DOMAIN_MATCH_MAX_FINDINGS_PER_SIDE } from "@/lib/audit/domain-match/limits";
import { Section } from "@/components/redesign/primitives/section";
import { SeverityPill } from "@/components/redesign/primitives/severity-pill";
import { Button } from "@/components/ui/button";
import type {
  DomainCompareFinding, DomainCompareResponse, DomainCompareStillThere,
  DomainHistoryEntry, DomainHistoryResponse,
} from "@/lib/audit/domain-match/compare-types";
import { gradeRank, severityLabel } from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";

export interface DomainCompareViewProps {
  history: DomainHistoryResponse;
  data: DomainCompareResponse | null;
  selectedOlderId: string;
  onSelectOlder: (resultId: string) => void;
  onRetry: () => void;
  retrying: boolean;
  /** The page shows an error: stop the spinners and keep the retry. */
  stalled?: boolean;
}

type Outcome = keyof NonNullable<DomainCompareResponse["groups"]>;
type FindingItem = DomainCompareFinding | DomainCompareStillThere;

const outcomeLabels = {
  fixed: {
    title: "Fixed", description: "No longer found", empty: "Nothing fixed", Icon: Check,
    ink: "text-[color-mix(in_oklab,var(--grade-a)_72%,var(--ink-1000))] dark:text-[color-mix(in_oklab,var(--grade-a)_65%,var(--ink-0))]",
    underline: "aria-pressed:border-grade-a",
  },
  stillThere: {
    title: "Still there", description: "Found in both results", empty: "No findings in both results", Icon: ArrowDownLeft,
    ink: "text-amber-700 dark:text-amber-300", underline: "aria-pressed:border-amber-600",
  },
  new: {
    title: "New", description: "Found in the live result", empty: "Nothing new", Icon: Plus,
    ink: "text-[color-mix(in_oklab,var(--severity-high)_72%,var(--ink-1000))] dark:text-[color-mix(in_oklab,var(--severity-high)_65%,var(--ink-0))]",
    underline: "aria-pressed:border-severity-high",
  },
} as const;
const outcomes: Outcome[] = ["fixed", "stillThere", "new"];
const labelClass = "font-mono text-[10px] leading-[1.35] font-medium tracking-[0.07em] text-muted-foreground uppercase";
const noteTextClass = "font-mono text-[11px] leading-[1.35] text-ink-600 dark:text-ink-300";
const statusLabels: Record<DomainCompareFinding["status"], string> = {
  OPEN: "Open",
  ACCEPTED_RISK: "Accepted risk",
  FALSE_POSITIVE: "False positive",
  FIXED: "Fixed",
  RESOLVED: "Resolved",
};

export function DomainCompareHeading({ domainLabel }: { domainLabel: string }) {
  return (
    <div className="min-w-0 space-y-2">
      <span className={cn(labelClass, "flex items-center gap-2")}>
        <GitCompareArrows className="size-4" aria-hidden="true" /> Compare audits
      </span>
      <h1 className="text-[clamp(1.9rem,4vw,2.5rem)] leading-[1.1] font-semibold tracking-tight">{domainLabel}</h1>
    </div>
  );
}

export function DomainCompareView({ history, data, selectedOlderId, onSelectOlder, onRetry, retrying, stalled = false }: DomainCompareViewProps) {
  const [outcome, setOutcome] = useState<Outcome>("stillThere");
  const findingsId = useId();
  const older = history.history.find((entry) => entry.resultId === selectedOlderId);
  const comparison = data?.older.resultId === selectedOlderId ? data : null;
  const groups = comparison?.groups;
  const active = outcomeLabels[outcome];
  // A live finding can match several older ones, so the older "Visible
  // findings" tile can exceed Fixed + Still there.
  const merges = groups?.stillThere.some((pair) => pair.older.length > 1) ?? false;
  const resultDates = comparison && { older: comparison.older.createdAt, live: comparison.live.createdAt };

  return (
    <div className="@container/compare">
      <div className="grid items-start gap-4 @min-[46rem]/compare:grid-cols-[minmax(185px,0.8fr)_minmax(0,3fr)]">
        <ResultHistory history={history} selectedOlderId={selectedOlderId} onSelectOlder={onSelectOlder} />
        <div className="@container/content min-w-0 space-y-3">
          {older && <SummaryTiles older={older} live={history.live} data={comparison} />}
          {history.history.length === 0 ? (
            <p className="rounded-[12px] border border-border bg-card p-6 text-sm text-muted-foreground">No older results to compare.</p>
          ) : groups && !retrying && !comparison.match.inProgress ? (
            <section className="overflow-hidden rounded-[12px] border border-border bg-card" aria-labelledby={findingsId}>
              <div role="group" aria-label="Filter findings by outcome" className="grid grid-cols-3 border-b border-border bg-muted/25 px-1 sm:px-2">
                {outcomes.map((key) => {
                  const { title, Icon, ink, underline } = outcomeLabels[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={key === outcome}
                      onClick={() => setOutcome(key)}
                      className={cn(
                        "flex min-w-0 cursor-pointer flex-wrap items-center justify-center gap-1.5 border-b-2 border-transparent px-1.5 py-3 text-xs font-medium hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none aria-pressed:bg-card sm:text-sm",
                        underline,
                      )}
                    >
                      <Icon className={cn("size-3.5", ink)} aria-hidden="true" /> {title}{" "}
                      <span className={cn("font-mono text-[11px] tabular-nums", ink)}>{groups[key].length}</span>
                    </button>
                  );
                })}
              </div>
              <div className="space-y-3 p-3 sm:p-4">
                <div>
                  <h2 id={findingsId} className="text-base font-semibold">{active.title}</h2>
                  <p className="text-sm text-muted-foreground">{active.description}</p>
                  {merges && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Some live findings match more than one older finding. Still there counts each live finding once.
                    </p>
                  )}
                </div>
                <FindingList
                  key={`${selectedOlderId}-${outcome}`}
                  items={groups[outcome]}
                  empty={active.empty}
                  side={outcome === "fixed" ? "older" : "live"}
                  resultDates={resultDates}
                />
              </div>
            </section>
          ) : (
            <ComparisonState key={selectedOlderId} data={comparison} onRetry={onRetry} retrying={retrying} stalled={stalled} />
          )}
        </div>
      </div>
    </div>
  );
}

const resultTimeFormat = new Intl.DateTimeFormat("en-NZ", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });

/** Dates that more than one rail entry shares: those entries also show the time. */
function sharedDates(history: DomainHistoryResponse) {
  const counts = new Map<string, number>();
  for (const { createdAt } of [history.live, ...history.history]) {
    const date = formatResultDate(createdAt);
    counts.set(date, (counts.get(date) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([date]) => date));
}

function ResultHistory({ history, selectedOlderId, onSelectOlder }: Pick<DomainCompareViewProps, "history" | "selectedOlderId" | "onSelectOlder">) {
  const historyId = useId();
  const shared = sharedDates(history);
  return (
    <aside className="rounded-[12px] border border-border bg-card p-3 @min-[46rem]/compare:sticky @min-[46rem]/compare:top-3" aria-labelledby={historyId}>
      <h2 id={historyId} className="flex items-center gap-2 px-1 py-0.5 text-sm font-semibold">
        <Clock3 className="size-4 text-muted-foreground" aria-hidden="true" /> Result history
      </h2>
      <div className="mt-3 space-y-2">
        <p className={cn(labelClass, "px-1")}>Live result</p>
        <div className="flex items-center gap-2 rounded-[8px] border border-border bg-muted/45 px-2.5 py-2">
          <HistoryEntry result={history.live} shared={shared} />
        </div>
        {history.history.length > 0 && (
          <>
            <p className={cn(labelClass, "mt-3 px-1")}>Older results</p>
            <ol className="grid max-h-[min(38dvh,23rem)] gap-1.5 overflow-y-auto @min-[31rem]/compare:grid-cols-2 @min-[46rem]/compare:grid-cols-1">
              {history.history.map((entry) => {
                const selected = entry.resultId === selectedOlderId;
                return (
                  <li key={entry.resultId}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onSelectOlder(entry.resultId)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-[8px] border border-transparent px-2.5 py-2 text-left hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
                        selected && "border-[color-mix(in_oklab,var(--border)_63%,var(--amber-500))] bg-[color-mix(in_oklab,var(--card)_90%,var(--amber-500))]",
                      )}
                    >
                      <HistoryEntry result={entry} shared={shared} />
                      {selected && <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
    </aside>
  );
}

function HistoryEntry({ result, shared }: { result: DomainHistoryEntry; shared: Set<string> }) {
  const { createdAt, grade, visibleFindingCount } = result;
  const date = formatResultDate(createdAt);
  return (
    <>
      <GradePill grade={grade} size="sm" />
      <span className="min-w-0 flex-1">
        <time className="block text-sm font-medium" dateTime={createdAt}>
          {shared.has(date) ? `${date} · ${resultTimeFormat.format(new Date(createdAt))} UTC` : date}
        </time>
        <span className="block font-mono text-[10.5px] text-muted-foreground">
          {visibleFindingCount} visible {visibleFindingCount === 1 ? "finding" : "findings"}
        </span>
      </span>
    </>
  );
}

function SummaryTiles({ older, live, data }: {
  older: DomainHistoryEntry; live: DomainHistoryEntry; data: DomainCompareResponse | null;
}) {
  const oldStats = data?.older ?? older;
  const liveStats = data?.live ?? live;
  const gradeDelta = oldStats.grade && liveStats.grade ? gradeRank(liveStats.grade) - gradeRank(oldStats.grade) : null;
  const scoreDelta = data?.delta.score ?? null;
  const groups = data?.groups;
  const olderCount = groups
    ? groups.fixed.length + groups.stillThere.reduce((total, finding) => total + finding.older.length, 0)
    : data?.sideBySide?.older.length ?? older.visibleFindingCount;
  const liveCount = groups
    ? groups.stillThere.length + groups.new.length
    : data?.sideBySide?.newer.length ?? live.visibleFindingCount;

  return (
    <div role="group" aria-label="Result changes" className="grid grid-cols-2 gap-2 @min-[35rem]/content:grid-cols-3 @min-[35rem]/content:gap-3">
      <CompareSummaryTile
        label="Grade"
        value={<>
          <GradePill grade={oldStats.grade} size="sm" /> <ChangeArrow /> <GradePill grade={liveStats.grade} size="sm" />
          {gradeDelta !== null && (
            <DeltaText delta={gradeDelta}>{gradeDelta === 0 ? "No change" : `${signed(gradeDelta)} ${Math.abs(gradeDelta) === 1 ? "grade" : "grades"}`}</DeltaText>
          )}
        </>}
        sub="Older → live"
        className="[&>span:nth-child(2)]:flex-wrap"
      />
      <CompareSummaryTile
        label="Score"
        value={<>{oldStats.score ?? "—"} <ChangeArrow /> {liveStats.score ?? "—"}</>}
        sub={scoreDelta === null ? null : <DeltaText delta={scoreDelta}>{signed(scoreDelta)} pts</DeltaText>}
      />
      <CompareSummaryTile
        label="Visible findings"
        value={<>{olderCount} <ChangeArrow /> {liveCount}</>}
        sub="Older → live"
        className="col-span-2 @min-[35rem]/content:col-span-1"
      />
    </div>
  );
}

function ChangeArrow() {
  return <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-label="to" role="img" />;
}

function signed(number: number) {
  return number > 0 ? `+${number}` : String(number).replace("-", "−");
}

function DeltaText({ delta, children }: { delta: number; children: React.ReactNode }) {
  return (
    <span className={cn("shrink-0 font-mono text-[11px] font-medium tabular-nums", {
      "text-[color-mix(in_oklab,var(--grade-a)_72%,var(--ink-1000))] dark:text-[color-mix(in_oklab,var(--grade-a)_68%,var(--ink-0))]": delta > 0,
      "text-severity-critical": delta < 0,
      "text-muted-foreground": delta === 0,
    })}>
      {children}
    </span>
  );
}

function currentFinding(item: FindingItem) {
  return "newer" in item ? item.newer : item;
}

type ResultDates = { older: string; live: string } | null;
/** The result an unpaired finding belongs to: Fixed lists older findings, New lists live ones. */
type Side = "older" | "live";

function FindingList({ items, empty, side, compact = false, resultDates = null }: {
  items: FindingItem[]; empty: string; side: Side; compact?: boolean; resultDates?: ResultDates;
}) {
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  const limit = compact ? 3 : 5;
  if (items.length === 0) return <p className="py-3 text-sm text-muted-foreground">{empty}</p>;

  return (
    <div className="min-w-0 space-y-2">
      <ul id={listId} className="@container/findings grid gap-2">
        {items.slice(0, showAll ? undefined : limit).map((item) => (
          <ComparisonFinding item={item} compact={compact} side={side} resultDates={resultDates} key={currentFinding(item).id} />
        ))}
      </ul>
      {items.length > limit && (
        <Button type="button" variant="ghost" size="sm" aria-controls={listId} aria-expanded={showAll} onClick={() => setShowAll((all) => !all)}>
          {showAll ? "Show fewer" : `Show ${items.length - limit} more`}
        </Button>
      )}
    </div>
  );
}

function ComparisonFinding({ item, compact, side, resultDates }: {
  item: FindingItem; compact: boolean; side: Side; resultDates: ResultDates;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const finding = currentFinding(item);
  const pair = "newer" in item ? item : null;
  const location = finding.filePath && (finding.lineNumber === null ? finding.filePath : `${finding.filePath}:${finding.lineNumber}`);
  const toggle = () => setExpanded((open) => !open);
  const hasChangeNotes = pair?.cameBack || pair?.severityChange || (pair?.older.length ?? 0) > 1;
  // FindingRow labels a resolved finding "ready to re-check", an action the
  // comparison doesn't have, so the plain status goes in the footer instead.
  const resolved = finding.status === "RESOLVED";
  const showTriage = resolved || (!finding.markMovedFrom && (finding.status === "ACCEPTED_RISK" || finding.status === "FALSE_POSITIVE"));
  const historicalFindings = pair?.older ?? [];
  const ownSide: Side = pair ? "live" : side;

  return (
    <li className="min-w-0">
      {!compact && (
        <div className={cn("hidden @min-[34rem]/findings:block", (hasChangeNotes || showTriage || (expanded && pair)) && "[&>div:first-child]:rounded-b-none")}>
          <FindingRow
            finding={{
              ...finding, filePath: location,
              status: resolved ? undefined : finding.status,
              // The comparison knows two results, not the finding's whole life:
              // no "first seen", no run streak, no score impact, and the
              // history names the side each row comes from.
              firstSeen: null,
              persistentRuns: null,
              scoreImpact: null,
              history: [
                ...historicalFindings.map((row) => ({ run: sideLabel("older", resultDates?.older ?? row.createdAt), status: statusLabels[row.status] })),
                { run: sideLabel(ownSide, resultDates?.[ownSide] ?? finding.createdAt), status: statusLabels[finding.status] },
              ],
            }}
            expanded={expanded}
            onToggle={toggle}
          />
          {expanded && pair && (
            <div className={cn("border-x border-b border-border bg-muted/20 px-4 py-3", !hasChangeNotes && !showTriage && "rounded-b-[8px]")}>
              <OlderFindings findings={historicalFindings} />
            </div>
          )}
          {(hasChangeNotes || showTriage) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-b-[8px] border-x border-b border-border bg-muted/25 px-3 py-2">
              {showTriage && <StatusBadge finding={finding} />}
              <ChangeNotes pair={pair} />
            </div>
          )}
        </div>
      )}
      <div className={cn("overflow-hidden rounded-[8px] border border-border", !compact && "@min-[34rem]/findings:hidden")}>
        <button
          type="button"
          className="flex w-full cursor-pointer items-start gap-2.5 px-3 py-3 text-left hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={toggle}
        >
          <ChevronRight className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground", expanded && "rotate-90")} aria-hidden="true" />
          <span className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
            <span className="flex flex-wrap items-center gap-2">
              <SeverityPill severity={finding.severity} />
              {finding.auditorSeverity && <span className={noteTextClass}>auditor: {severityLabel(finding.auditorSeverity)}</span>}
              {!finding.markMovedFrom && <StatusBadge finding={finding} />}
            </span>
            <span className="text-sm leading-snug font-medium">{finding.title}</span>
            {location && <span className="max-w-full truncate font-mono text-[10.5px] text-muted-foreground" title={location}>{location}</span>}
          </span>
        </button>
        <div id={detailsId} hidden={!expanded} className="space-y-3 border-t border-border bg-muted/20 p-3 text-sm leading-relaxed">
          <p>{finding.description}</p>
          <CodeDiffBlock title="Current code" tone="bad" code={finding.codeSnippet} />
          <CodeDiffBlock title="Suggested fix" tone="good" code={finding.suggestion} />
          {finding.markMovedFrom && (
            <div className="space-y-1">
              <p className={labelClass}>Moved mark source</p>
              <p className="wrap-anywhere">{finding.markMovedFrom.title}</p>
            </div>
          )}
          {pair && <OlderFindings findings={historicalFindings} />}
        </div>
        {(hasChangeNotes || finding.markMovedFrom) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-muted/25 px-3 py-2">
            <ChangeNotes pair={pair} />
            {finding.markMovedFrom && <MovedMarkOrigin origin={finding.markMovedFrom} />}
          </div>
        )}
      </div>
    </li>
  );
}

const sideNames: Record<Side, string> = { older: "Older", live: "Live" };

function sideLabel(side: Side, createdAt: string) {
  return `${sideNames[side]} · ${formatResultDate(createdAt)}`;
}

function ChangeNotes({ pair }: { pair: DomainCompareStillThere | null }) {
  return (
    <>
      {pair && pair.older.length > 1 && (
        <span className={noteTextClass}>Matches {pair.older.length} older findings</span>
      )}
      {pair?.cameBack && (
        <span className={cn(noteTextClass, "inline-flex items-center gap-1.5")}>
          <RotateCcw className="size-3 shrink-0" aria-hidden="true" /> Came back
        </span>
      )}
      {pair?.severityChange && (
        <span className={cn(noteTextClass, "inline-flex items-center gap-1.5")}>
          <span className="sr-only">Severity changed from </span>{severityLabel(pair.severityChange.from)}
          <ArrowRight className="size-3 shrink-0" aria-label="to" role="img" />
          {severityLabel(pair.severityChange.to)}
        </span>
      )}
    </>
  );
}

function StatusBadge({ finding }: { finding: DomainCompareFinding }) {
  switch (finding.status) {
    case "OPEN": return null;
    case "FIXED": return <FindingTierBadge status={finding.status} />;
    default:
      return <span className="rounded-[4px] border border-border bg-muted px-1.5 py-0.5 font-mono text-[10.5px]">{statusLabels[finding.status]}</span>;
  }
}

function OlderFindings({ findings }: { findings: DomainCompareFinding[] }) {
  return (
    <div className="space-y-1">
      <p className={labelClass}>In the older result</p>
      <ul className="space-y-1">
        {findings.map((older) => (
          <li key={older.id} className="flex flex-wrap items-center gap-1.5 text-xs">
            <SeverityPill severity={older.severity} />
            <span>{older.title}</span>
            <StatusBadge finding={older} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function fallbackNote(data: DomainCompareResponse) {
  if (data.blocked === "NOT_CERTIFIED") return "A result has incomplete or unverified findings. Both lists are shown below.";
  if (data.blocked === "NOT_GRADED") return "A result has no grade. Both lists are shown below.";
  if (data.match.errorCode === "TOO_LARGE") return `Matching supports up to ${DOMAIN_MATCH_MAX_FINDINGS_PER_SIDE} visible findings per result. Both lists are shown below.`;
  if (data.match.stale) return "The findings changed since matching. Both lists are shown below.";
  return "Matching failed. Both finding lists are shown below.";
}

function ComparisonState({ data, onRetry, retrying, stalled }: Pick<DomainCompareViewProps, "data" | "onRetry" | "retrying" | "stalled">) {
  if (!data && stalled && !retrying) return null;
  // After a failed automatic match the pair still has no match, so it is not
  // matching any more: show both lists and a retry.
  const failedStart = Boolean(stalled && data?.match.status === "NONE" && !data.match.inProgress && !data.match.reauditRunning);
  if (!data || retrying || data.match.inProgress || (data.match.status === "NONE" && data.blocked === null && !failedStart)) {
    return (
      <div className="flex min-h-40 items-center justify-center gap-3 rounded-[12px] border border-border bg-card p-6 text-sm text-muted-foreground" role="status">
        <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
        {data || retrying ? "Matching findings…" : "Loading comparison…"}
      </div>
    );
  }
  if (!data.sideBySide) return null;

  const { older, newer } = data.sideBySide;
  const retryable = (data.match.retryable || failedStart) && data.blocked === null && data.match.errorCode !== "TOO_LARGE";
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-[color-mix(in_oklab,var(--border)_68%,var(--amber-500))] bg-[color-mix(in_oklab,var(--card)_92%,var(--amber-500))] px-4 py-3">
        <p className="flex items-start gap-2 text-sm" role="status">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden="true" /> {fallbackNote(data)}
        </p>
        {retryable && (
          <Button size="sm" variant="outline" type="button" onClick={onRetry}>
            <RotateCcw className="size-3.5" aria-hidden="true" /> Retry matching
          </Button>
        )}
      </div>
      <div className="grid gap-3 @min-[38rem]/content:grid-cols-2">
        <Section title="Older result" hint={`${older.length} ${older.length === 1 ? "finding" : "findings"}`}>
          <FindingList items={older} empty="No findings in this result" side="older" compact />
        </Section>
        <Section title="Live result" hint={`${newer.length} ${newer.length === 1 ? "finding" : "findings"}`}>
          <FindingList items={newer} empty="No findings in this result" side="live" compact />
        </Section>
      </div>
    </div>
  );
}
