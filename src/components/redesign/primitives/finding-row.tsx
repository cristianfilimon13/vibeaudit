"use client";

import { useId, useRef } from "react";
import { ChevronRight, ExternalLink, Loader2, ShieldCheck } from "lucide-react";
import { FindingAgeBadge } from "@/components/findings/finding-age-badge";
import {
  FindingReauditBadge,
  type FindingReauditLabel,
} from "@/components/findings/finding-reaudit-badge";
import { FindingTierBadge } from "@/components/findings/finding-tier-badge";
import { Button } from "@/components/ui/button";
import { SeverityPill } from "@/components/redesign/primitives/severity-pill";
import { CodeDiffBlock } from "@/components/redesign/primitives/code-diff-block";
import { MovedMarkOrigin } from "@/components/redesign/primitives/moved-mark-origin";
import { useFocusAfterStatusChange } from "@/hooks/use-focus-after-status-change";
import { DOMAIN_META } from "@/lib/domain-labels";
import type { MarkOrigin } from "@/lib/findings/mark-origin";
import { tierOf } from "@/lib/findings/tiers";
import { severityLabel } from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";

// Toggle the per-row "+N pts" score badge. Hidden for now — flip to `true` to bring it back.
const SHOW_SCORE_BADGE = false;

export interface FindingRowData {
  id: string;
  ref?: string | null;
  // The reviewed severity (`effectiveSeverity`): the one the grade uses.
  severity: string;
  // The auditor's severity when the reviewer changed it (`changedAuditorSeverity`).
  auditorSeverity?: string | null;
  status?: string;
  title: string;
  description: string;
  // Legacy sub-tag (Finding.category).
  category?: string | null;
  filePath?: string | null;
  codeSnippet?: string | null;
  suggestion?: string | null;
  lineageStatus?: string | null;
  firstSeenAt?: string | null;
  occurrenceCount?: number | null;
  /** `null` hides the row: the caller can't state it as a fact. */
  firstSeen?: string | null;
  persistentRuns?: number | null;
  effort?: string;
  /** `null` hides the score-impact row, like `firstSeen`. */
  scoreImpact?: number | null;
  wcagRef?: string;
  history?: { run: string; status: string }[];
  recheckEvidence?: RecheckEvidence | null;
  recheckNote?: boolean;
  recheckFailed?: boolean;
  recheckReasoning?: string | null;
  markMovedFrom?: MarkOrigin | null;
  /** New or Still there after a single-domain re-audit (domain page only). */
  reauditLabel?: FindingReauditLabel | null;
}

export interface RecheckEvidence {
  file: string;
  line?: number;
  quote: string;
}

export interface FindingRowProps {
  finding: FindingRowData;
  expanded: boolean;
  onToggle: () => void;
  onMarkResolved?: (id: string) => void;
  onSnooze?: (id: string) => void;
  onRecheck?: (id: string) => void;
  onAcceptRisk?: (id: string) => void;
  rechecking?: boolean;
  sourceLink?: { url: string; label: string } | null;
}

export function FindingRow({
  finding,
  expanded,
  onToggle,
  onMarkResolved,
  onSnooze,
  onRecheck,
  onAcceptRisk,
  rechecking = false,
  sourceLink,
}: FindingRowProps) {
  const detailsId = useId();
  // A status change disables or removes the button the user pressed, and it can
  // move the row to another tier section. Focus follows the row's own toggle.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const expectStatusChange = useFocusAfterStatusChange(
    finding.id,
    finding.status ?? "",
    toggleRef
  );
  const scoreImpact = finding.scoreImpact ?? 0;
  const tier = tierOf(finding);
  const dimmed = tier === "accepted" || tier === "falsePositive" || tier === "resolved";
  const fixed = finding.status === "FIXED";
  const resolved = finding.status === "RESOLVED";
  const recheckLocked =
    rechecking ||
    (finding.status != null &&
      finding.status !== "OPEN" &&
      finding.status !== "RESOLVED");
  const statusLabel = getFindingStatusLabel(finding.status);
  const showStatusLabel = Boolean(statusLabel) && tier !== "resolved";
  // "Still there" describes the last re-audit. A fix verified after it (or a
  // comparative run's resolved copy) makes it false, so the row shows only the
  // Fixed / Resolved badge.
  const reauditLabel =
    tier === "resolved" && finding.reauditLabel?.kind === "still-there"
      ? null
      : finding.reauditLabel;
  // Hidden for "General" and for any value DOMAIN_META doesn't recognize
  // (free-text static-analyzer categories, stale legacy data).
  const subtagLabel = finding.category ? DOMAIN_META[finding.category]?.label : undefined;

  return (
    // A dimmed row (accepted risk, false positive, fixed) mutes its title colour. Element
    // opacity would drop every text in it, the details included, below 4.5:1.
    <div className="overflow-hidden rounded-[10px] border">
      {/* One native button, named by the text it shows: the severity, the
          ref, the title, the file and the badges. No nested control: the
          "View fix" hint is part of the button, it opens the same details.
          The {" "} between the parts keeps the words apart in the name; a
          flex container does not render them. */}
      <button
        ref={toggleRef}
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={detailsId}
        className={cn(
          "group flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          expanded && "bg-ink-50 dark:bg-ink-1000"
        )}
      >
        <ChevronRight
          className={cn(
            "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            expanded && "rotate-90"
          )}
        />
        <span className="w-[88px] shrink-0">
          <SeverityPill severity={finding.severity} />
        </span>{" "}
        <span className="w-[56px] shrink-0 font-mono text-[11px] text-muted-foreground">
          {finding.ref ?? ""}
        </span>{" "}
        {subtagLabel && (
          <span className="shrink-0 rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
            {subtagLabel}
          </span>
        )}{" "}
        <span className="flex min-w-0 flex-1 flex-col">
          <span
            className={cn(
              "truncate text-sm font-medium",
              // ink-600, not the muted foreground: the open header's ink-50
              // takes the muted grey below 4.5:1.
              dimmed && "text-ink-600 dark:text-muted-foreground"
            )}
          >
            {finding.title}
          </span>{" "}
          {finding.filePath && (
            <span className="truncate font-mono text-[10.5px] text-muted-foreground">
              {finding.filePath}
            </span>
          )}{" "}
          {/* Under the title, not in the badge strip: "Still there since … or
              earlier" is the widest badge, and in the strip it took the title's
              width on a narrow row. */}
          {reauditLabel && (
            <span className="mt-1 flex min-w-0">
              <FindingReauditBadge label={reauditLabel} />
            </span>
          )}
        </span>{" "}
        {SHOW_SCORE_BADGE && (
          <span className="shrink-0 rounded-[4px] bg-grade-a/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-grade-a">
            +{scoreImpact} pts
          </span>
        )}{" "}
        {finding.auditorSeverity && (
          // The reviewer changed the severity: say what the auditor gave, so
          // a MEDIUM pill on a ref like "H-02" does not read as a mistake. A
          // badge, not a line under the pill: "auditor: Critical" overflows
          // the 88px pill column. ink-600, not the muted foreground: the open
          // header's ink-50 takes the muted grey below 4.5:1.
          <span className="shrink-0 rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px] font-medium text-ink-600 dark:text-muted-foreground">
            {`auditor: ${severityLabel(finding.auditorSeverity)}`}
          </span>
        )}{" "}
        <FindingAgeBadge
          firstSeenAt={finding.firstSeenAt}
          occurrenceCount={finding.occurrenceCount}
        />{" "}
        <FindingTierBadge
          status={finding.status}
          lineageStatus={finding.lineageStatus}
        />{" "}
        {showStatusLabel && (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold",
              fixed
                ? "border-grade-a/20 bg-grade-a/10 text-grade-a"
                : "border-amber-500/20 bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300"
            )}
          >
            {fixed && <ShieldCheck className="h-3 w-3" />}
            {statusLabel}
          </span>
        )}{" "}
        {!expanded && (
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-amber-700 group-hover:text-amber-800 dark:text-amber-500 dark:group-hover:text-amber-400">
            View fix <span aria-hidden="true">→</span>
          </span>
        )}
      </button>
      {/* Collapsed, the details stay mounted for the height transition, so
          `inert` takes their controls out of the tab order and `aria-hidden`
          out of the accessibility tree. */}
      <div
        id={detailsId}
        inert={!expanded}
        aria-hidden={expanded ? undefined : true}
        className={cn(
          "grid grid-cols-1 overflow-hidden transition-[grid-template-rows] duration-150 ease-out motion-reduce:transition-none",
          expanded ? "grid-rows-[minmax(0,1fr)]" : "grid-rows-[minmax(0,0fr)]"
        )}
      >
        <div className="grid min-h-0 grid-cols-1 gap-4 border-t bg-ink-50 p-4 wrap-anywhere dark:bg-ink-1000 md:grid-cols-[2fr_1fr]">
          <div className="min-w-0 space-y-4">
            <div>
              <div className="mb-1.5 font-mono text-[9.5px] uppercase tracking-[0.08em] text-muted-foreground">
                What&apos;s wrong
              </div>
              <p className="text-sm leading-relaxed text-foreground/80">{finding.description}</p>
            </div>
            <CodeDiffBlock title="Current code" tone="bad" code={finding.codeSnippet} />
            <CodeDiffBlock title="Suggested fix" tone="good" code={finding.suggestion} />
            {finding.markMovedFrom && (
              <div>
                <div className="mb-1.5 font-mono text-[9.5px] uppercase tracking-[0.08em] text-muted-foreground">
                  Moved mark source
                </div>
                <p className="text-sm wrap-anywhere text-foreground/80">{finding.markMovedFrom.title}</p>
              </div>
            )}
            {fixed && finding.recheckEvidence && (
              <div className="rounded-[10px] border border-grade-a/20 bg-grade-a/5 p-3">
                <div className="mb-1.5 flex items-center gap-1.5 font-mono text-[9.5px] uppercase tracking-[0.08em] text-grade-a">
                  <ShieldCheck className="h-3 w-3" />
                  Verified — evidence
                </div>
                <div className="font-mono text-[10.5px] text-muted-foreground">
                  {finding.recheckEvidence.file}
                  {finding.recheckEvidence.line ? `:${finding.recheckEvidence.line}` : ""}
                </div>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] text-foreground/80">
                  {finding.recheckEvidence.quote}
                </pre>
              </div>
            )}
            {finding.recheckFailed && (
              <div className="rounded-[10px] border border-amber-500/20 bg-amber-50 p-3 text-[12px] leading-relaxed text-amber-800 dark:bg-amber-500/10 dark:text-amber-200">
                <p className="mb-1.5">
                  <span className="font-mono text-[9.5px] uppercase tracking-[0.08em]">
                    Re-check failed
                  </span>
                  <br />
                  {finding.recheckReasoning}
                </p>
                The re-check gave no verdict, so the finding keeps its status.
              </div>
            )}
            {finding.recheckNote && (
              <div className="rounded-[10px] border border-amber-500/20 bg-amber-50 p-3 text-[12px] leading-relaxed text-amber-800 dark:bg-amber-500/10 dark:text-amber-200">
                {finding.recheckReasoning && (
                  <p className="mb-1.5">
                    <span className="font-mono text-[9.5px] uppercase tracking-[0.08em] opacity-70">
                      Re-check verdict
                    </span>
                    <br />
                    {finding.recheckReasoning}
                  </p>
                )}
                Re-check verifies the impact of this issue in the current file. If you
                rewrote a big piece of code to solve it, re-run the full audit for this
                domain.
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {onMarkResolved && !fixed && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={resolved}
                  onClick={() => {
                    expectStatusChange();
                    onMarkResolved?.(finding.id);
                  }}
                >
                  {resolved ? "Resolved" : "Mark resolved"}
                </Button>
              )}
              {onAcceptRisk && finding.status === "OPEN" && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    expectStatusChange();
                    onAcceptRisk(finding.id);
                  }}
                >
                  Accept risk
                </Button>
              )}
              {onSnooze && (
                <Button size="sm" variant="outline" onClick={() => onSnooze(finding.id)}>
                  Snooze
                </Button>
              )}
              {sourceLink && (
                <Button size="sm" variant="outline" asChild>
                  <a href={sourceLink.url} target="_blank" rel="noreferrer">
                    <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                    {sourceLink.label}
                  </a>
                </Button>
              )}
              {onRecheck && (
                <Button
                  size="sm"
                  variant={recheckLocked ? "outline" : "default"}
                  disabled={recheckLocked}
                  aria-busy={rechecking}
                  className={cn(
                    recheckLocked &&
                      "border-muted bg-muted text-muted-foreground hover:bg-muted"
                  )}
                  onClick={() => {
                    expectStatusChange();
                    onRecheck(finding.id);
                  }}
                >
                  {rechecking && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                  {fixed && !rechecking && <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />}
                  {fixed ? "Fixed" : rechecking ? "Re-checking" : "Re-check this finding"}
                </Button>
              )}
            </div>
          </div>
          <aside className="min-w-0 space-y-4 rounded-[10px] border bg-card p-4">
            <div className="space-y-2">
              <div className="font-mono text-[9.5px] uppercase tracking-[0.08em] text-muted-foreground">
                Context
              </div>
              <dl className="grid grid-cols-[92px_1fr] gap-y-2 text-xs">
                {finding.firstSeen !== null && (
                  <ContextRow label="First seen" value={finding.firstSeen || "Current run"} />
                )}
                {finding.persistentRuns !== null && (
                  <ContextRow
                    label="Persistent"
                    value={`${finding.persistentRuns ?? 1} consecutive runs`}
                  />
                )}
                <ContextRow label="Effort" value={finding.effort || "Medium"} />
                {finding.scoreImpact !== null && (
                  <ContextRow
                    label="Score impact"
                    value={`+${scoreImpact} pts when resolved`}
                  />
                )}
                <ContextRow label="WCAG ref" value={finding.wcagRef || "N/A"} />
              </dl>
            </div>

            <div className="h-px bg-border" />

            <div className="space-y-2">
              <div className="font-mono text-[9.5px] uppercase tracking-[0.08em] text-muted-foreground">
                History
              </div>
              <div className="space-y-1.5 font-mono text-[11px]">
                {(finding.history ?? [{ run: "Current run", status: "Open" }]).map((item, index) => (
                  <div
                    key={`${item.run}-${item.status}-${index}`}
                    className="flex items-center justify-between"
                  >
                    <span className="text-muted-foreground">{item.run}</span>
                    <span className="text-foreground/80">
                      {getFindingStatusLabel(item.status) ?? item.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </aside>
        </div>
      </div>
      {finding.markMovedFrom && (
        <div className="border-t border-border bg-muted/25 px-3 py-2">
          <MovedMarkOrigin origin={finding.markMovedFrom} />
        </div>
      )}
    </div>
  );
}

function getFindingStatusLabel(status?: string): string | null {
  if (status === "RESOLVED") return "Resolved · ready to re-check";
  if (status === "FIXED") return "Fixed";
  return null;
}

function ContextRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium text-foreground/90">{value}</dd>
    </>
  );
}
