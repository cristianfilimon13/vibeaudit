"use client";

import type { RunCoverage } from "@/lib/audit/coverage-message";
import { cn } from "@/lib/utils";
import { formatCost, formatTokens } from "@/lib/usage/format";

export type CostSummaryMode = "ledger" | "byok_notional" | "none";

export interface CostSummaryData {
  actualCostUsd: number | null;
  actualCostMode: CostSummaryMode;
  estimatedCostUsd: number | null;
  estimatedCostLowUsd: number | null;
  estimatedCostHighUsd: number | null;
  estimatedTokens: number | null;
  estimateBasis: string | null;
  totalTokens: number;
  durationMs: number;
  /** Domains with a result. The averages per domain use it. */
  domainCount: number;
  engine: string | null;
}

interface CostSummaryProps {
  summary: CostSummaryData;
  /** The planned and the audited domains of the run. Without it, only the results count. */
  coverage?: RunCoverage | null;
}

function domainStat(summary: CostSummaryData, coverage: RunCoverage | null) {
  const total = coverage?.planned ?? summary.domainCount;
  if (!coverage || coverage.complete) return { total, sub: `${total} domains audited` };
  const notAudited = coverage.notEvaluated.length;
  return {
    total,
    sub: notAudited > 0 ? `${notAudited} not audited` : `${coverage.evaluated} audited so far`,
  };
}

function actualCostText(summary: CostSummaryData): string {
  if (summary.actualCostMode === "none") return "--";
  if (summary.actualCostUsd === null) return "--";
  if (summary.actualCostMode === "byok_notional") {
    return `${formatCost(summary.actualCostUsd)} on your key`;
  }
  return formatCost(summary.actualCostUsd);
}

function actualCostSubtext(summary: CostSummaryData, domainTotal: number): string {
  if (summary.actualCostMode === "none") return "No dollar cost for this engine";
  if (summary.actualCostMode === "byok_notional") return "Notional Anthropic usage";
  if (summary.actualCostUsd === null) return "No usage rows recorded";
  return `${domainTotal} domains`;
}

function comparisonText(summary: CostSummaryData): string | null {
  if (summary.estimatedCostUsd === null || summary.actualCostUsd === null) {
    return null;
  }
  if (summary.actualCostMode === "none") return null;
  return `est ${formatCost(summary.estimatedCostUsd)} -> real ${actualCostText(summary)}`;
}

const BASIS_TEXT: Record<string, string> = {
  model: "the model price list (no earlier run to learn from)",
  history: "the last completed runs of this project",
  history_tokens: "the token use of the last completed runs",
};

/**
 * How the real cost relates to the estimate. A real cost far above the
 * estimate reads as a bug unless the page says what the estimate was based on.
 */
function estimateVerdict(summary: CostSummaryData): string | null {
  const { actualCostUsd: actual, estimatedCostUsd: estimate } = summary;
  if (actual === null || estimate === null || estimate <= 0) return null;
  const low = summary.estimatedCostLowUsd ?? estimate;
  const high = summary.estimatedCostHighUsd ?? estimate;
  if (actual > high) {
    const ratio = actual / estimate;
    return ratio >= 1.5
      ? `${ratio.toFixed(1)}× the estimate.`
      : `Above the estimate range (${formatCost(low)}–${formatCost(high)}).`;
  }
  if (actual < low) return `Below the estimate range (${formatCost(low)}–${formatCost(high)}).`;
  return "Within the estimate range.";
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes <= 0) return "--";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

/** The body of the run page's "Run details" section: what the run cost and took. */
export function CostSummary({ summary, coverage = null }: CostSummaryProps) {
  const domains = domainStat(summary, coverage);
  const tokenSubtext =
    summary.domainCount > 0 && summary.totalTokens > 0
      ? `~${formatTokens(Math.round(summary.totalTokens / summary.domainCount))} / domain`
      : summary.engine === "codex_cli"
        ? "Token tracking from CLI output"
        : "No token usage recorded";
  const perDomainMs = summary.domainCount > 0 ? summary.durationMs / summary.domainCount : 0;
  const durationSubtext =
    perDomainMs <= 0
      ? "No timing recorded"
      : perDomainMs < 60_000
        ? "<1m / domain"
        : `~${formatDuration(perDomainMs)} / domain`;
  const comparison = comparisonText(summary);
  const verdict = estimateVerdict(summary);
  const overEstimate =
    summary.actualCostUsd !== null &&
    summary.estimatedCostHighUsd !== null &&
    summary.actualCostUsd > summary.estimatedCostHighUsd;
  const showBars =
    summary.actualCostMode !== "none" &&
    summary.actualCostUsd !== null &&
    summary.estimatedCostUsd !== null;
  const barMax = showBars
    ? Math.max(summary.actualCostUsd ?? 0, summary.estimatedCostUsd ?? 0)
    : 0;
  const basisText = summary.estimateBasis ? BASIS_TEXT[summary.estimateBasis] : undefined;

  return (
    <div className="space-y-4">
      <div>
        <p className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
          Run cost
        </p>
        <p className="mt-1 text-[26px] font-semibold leading-none tracking-tight-2 tabular-nums">
          {actualCostText(summary)}
        </p>
        <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
          {comparison ?? actualCostSubtext(summary, domains.total)}
        </p>
      </div>

      {showBars && (
        <div className="space-y-2" aria-hidden="true">
          <CostBar
            label="Estimate"
            value={summary.estimatedCostUsd ?? 0}
            max={barMax}
            className="bg-ink-300 dark:bg-white/25"
          />
          <CostBar
            label="Actual"
            value={summary.actualCostUsd ?? 0}
            max={barMax}
            className={overEstimate ? "bg-amber-500" : "bg-grade-a"}
          />
        </div>
      )}

      {verdict && (
        <p className="text-[13px] leading-snug">
          <span
            className={cn(
              "font-medium",
              overEstimate ? "text-amber-700 dark:text-amber-300" : "text-foreground"
            )}
          >
            {verdict}
          </span>
          {basisText && (
            <span className="text-muted-foreground"> The estimate used {basisText}.</span>
          )}
        </p>
      )}

      <dl className="grid grid-cols-3 gap-3 border-t border-border/60 pt-4">
        <DetailStat
          label="Tokens"
          value={summary.totalTokens > 0 ? formatTokens(summary.totalTokens) : "--"}
          sub={tokenSubtext}
        />
        <DetailStat label="Duration" value={formatDuration(summary.durationMs)} sub={durationSubtext} />
        <DetailStat
          label="Domains"
          value={String(domains.total)}
          sub={domains.sub}
        />
      </dl>
    </div>
  );
}

function CostBar({
  label,
  value,
  max,
  className,
}: {
  label: string;
  value: number;
  max: number;
  className: string;
}) {
  const width = max > 0 ? Math.max(2, (value / max) * 100) : 0;
  return (
    // The two amounts are in the "est -> real" line above; the bars only show the proportion.
    <div className="grid grid-cols-[62px_minmax(0,1fr)] items-center gap-2 font-mono text-[11px]">
      <span className="text-muted-foreground">{label}</span>
      <span className="h-2 overflow-hidden rounded-full bg-ink-100 dark:bg-white/[0.06]">
        <span className={cn("block h-full rounded-full", className)} style={{ width: `${width}%` }} />
      </span>
    </div>
  );
}

function DetailStat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="min-w-0">
      <dt className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
        {label}
      </dt>
      <dd className="mt-1 text-[15px] font-semibold tabular-nums">{value}</dd>
      <dd className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground" title={sub}>
        {sub}
      </dd>
    </div>
  );
}
