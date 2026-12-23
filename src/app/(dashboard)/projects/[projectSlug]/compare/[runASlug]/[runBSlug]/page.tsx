"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { notFound, useParams } from "next/navigation";
import { ArrowRight } from "lucide-react";
import type { AuditRefinementStatus } from "@/generated/prisma";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { Button } from "@/components/ui/button";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { Section } from "@/components/redesign/primitives/section";
import { ScoreTrend } from "@/components/redesign/primitives/score-trend";
import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";
import { CompareSummaryTile } from "@/components/redesign/primitives/compare-summary-tile";
import {
  CompareDiffTable,
  type CompareDiffRow,
} from "@/components/redesign/primitives/compare-diff-table";
import type { DomainOutcome, RunCoverage } from "@/lib/audit/coverage-message";
import { DOMAIN_META } from "@/lib/domain-labels";
import { gradeRank, gradeToScore } from "@/lib/redesign/severity";
import { useSidebar } from "@/components/redesign";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import { cn } from "@/lib/utils";

interface ComparedRun {
  id: string;
  /** Null for a partial run: it has no overall grade. */
  overallGrade: string | null;
  coverage?: RunCoverage | null;
  completedAt: string | null;
  gradingModel: string | null;
}

interface GradeChange {
  domain: string;
  /** Null: the domain was not in that run. */
  currentOutcome: DomainOutcome | null;
  previousOutcome: DomainOutcome | null;
  /** The grade and the score are null when that run did not audit the domain. */
  currentGrade: string | null;
  previousGrade: string | null;
  currentScore: number | null;
  previousScore: number | null;
}

interface ComparePayload {
  currentRun: ComparedRun;
  previousRun: ComparedRun;
  refinementStatus?: {
    current: string | null;
    previous: string | null;
  };
  gradeChanges: GradeChange[];
  classification?: "lineage" | "legacy";
  summary: { newCount: number; resolvedCount: number; carriedCount?: number | null };
}

type CompareState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; payload: ComparePayload };

/** The compare payload. Throws on an HTTP error: a failure is not a diff. */
async function readCompare(res: Response): Promise<ComparePayload> {
  if (!res.ok) {
    throw new Error(`Compare request failed (${res.status})`);
  }
  return (await res.json()) as ComparePayload;
}

export default function CompareDiffPage() {
  const params = useParams<{ runASlug: string; runBSlug: string }>();
  const { projectSlug, resolveRunId } = useProjectRoute();
  const runAId = resolveRunId(params.runASlug);
  const runBId = resolveRunId(params.runBSlug);
  const { setContext } = useSidebar();
  const [state, setState] = useState<CompareState>({ status: "loading" });
  // Retry bumps this to run the load effect again.
  const [attempt, setAttempt] = useState(0);
  const payload = state.status === "ready" ? state.payload : null;

  useEffect(() => {
    if (!runAId || !runBId || runAId === runBId) return;
    let alive = true;
    fetch(`/api/runs/${runAId}/compare/${runBId}`)
      .then(readCompare)
      .then((next) => {
        if (alive) setState({ status: "ready", payload: next });
      })
      .catch(() => {
        // The failure becomes the visible error state with Retry.
        if (alive) setState({ status: "error" });
      });
    return () => {
      alive = false;
    };
  }, [runAId, runBId, attempt]);

  function retryLoad() {
    setState({ status: "loading" });
    setAttempt((n) => n + 1);
  }

  useEffect(() => {
    setContext({ kind: "audits", items: undefined });
    return () => setContext({ kind: null });
  }, [setContext]);

  const runALabel = useMemo(() => shortRunId(runAId), [runAId]);
  const runBLabel = useMemo(() => shortRunId(runBId), [runBId]);

  const rows = useMemo<CompareDiffRow[]>(() => {
    if (!payload) return [];
    const mixedGradingModel =
      payload.currentRun.gradingModel !== payload.previousRun.gradingModel;
    return [...payload.gradeChanges]
      .map<CompareDiffRow>((row) => {
        const delta =
          mixedGradingModel || row.currentGrade === null || row.previousGrade === null
            ? null
            : gradeRank(row.currentGrade) - gradeRank(row.previousGrade);
        // A domain that was not in run A has no page there, so the row opens run B.
        const runSlug = row.currentOutcome === null ? params.runBSlug : params.runASlug;
        return {
          domain: row.domain,
          label: domainLabel(row.domain),
          gradeA: row.currentGrade,
          gradeB: row.previousGrade,
          outcomeA: row.currentOutcome,
          outcomeB: row.previousOutcome,
          delta,
          findingsA: null,
          findingsB: null,
          newCount: null,
          resolvedCount: null,
          href: `/projects/${projectSlug}/runs/${runSlug}/domains/${row.domain.toLowerCase()}`,
        };
      })
      .sort(byBiggestChange);
  }, [payload, projectSlug, params.runASlug, params.runBSlug]);

  if (!runAId || !runBId) {
    notFound();
  }

  if (params.runASlug === params.runBSlug) {
    return (
      <div className="rounded-[12px] border border-border bg-card p-6 text-sm">
        Pick two different runs.
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="flex flex-col items-center gap-3 rounded-[12px] border border-dashed p-8 text-center">
        <p role="alert" className="text-sm text-muted-foreground">
          Couldn&apos;t load this comparison.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={retryLoad}>
          Retry
        </Button>
      </div>
    );
  }
  if (!payload) {
    return (
      <LoadingSkeleton
        label="Loading comparison"
        className="h-80 animate-pulse rounded-[12px] bg-muted"
      />
    );
  }

  const { currentRun, previousRun } = payload;
  const mixedGradingModel = currentRun.gradingModel !== previousRun.gradingModel;
  // A partial run has no overall grade, so there is no overall change to show.
  const overallComparable = currentRun.overallGrade !== null && previousRun.overallGrade !== null;
  const avgScoreDelta = overallComparable ? averageScoreDelta(payload.gradeChanges) : null;
  const overallDelta =
    mixedGradingModel || !overallComparable
      ? 0
      : gradeRank(currentRun.overallGrade) - gradeRank(previousRun.overallGrade);
  const partialRuns = [
    { run: previousRun, slug: params.runBSlug, label: runBLabel },
    { run: currentRun, slug: params.runASlug, label: runALabel },
  ].filter(({ run }) => run.coverage && !run.coverage.complete);
  const auditedInBothCount = payload.gradeChanges.filter(auditedInBoth).length;
  const everyDomainCompared = auditedInBothCount === payload.gradeChanges.length;
  const countNotes = everyDomainCompared ? [] : findingCountNotes(payload, runALabel, runBLabel);
  const refinementEntries: Array<[string, AuditRefinementStatus | null]> = [
    [previousRun.id, payload.refinementStatus?.previous ?? null],
    [currentRun.id, payload.refinementStatus?.current ?? null],
  ].filter(
    (entry): entry is [string, AuditRefinementStatus | null] =>
      entry[1] !== "COMPLETED"
  );

  const dateA = formatShortDate(currentRun.completedAt);
  const dateB = formatShortDate(previousRun.completedAt);

  return (
    <div className="space-y-5">
      {/* Page header */}
      <section className="rounded-[16px] border border-border bg-card p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <BreadcrumbCrumb>Step 2 of 2 · Compare diff</BreadcrumbCrumb>
            <h1 className="text-[24px] font-semibold tracking-tight-2">
              Run #{runALabel}{" "}
              <span className="font-normal text-muted-foreground">vs.</span> Run #
              {runBLabel}
            </h1>
            <p className="text-sm text-muted-foreground">
              <strong className="text-grade-a">
                {payload.summary.resolvedCount} resolved
              </strong>{" "}
              ·{" "}
              <strong className="text-severity-critical">
                {payload.summary.newCount} new
              </strong>{" "}
              {mixedGradingModel ? (
                <>· the grading scale changed between these runs</>
              ) : avgScoreDelta === null ? (
                <>· score not comparable</>
              ) : (
                <>· score Δ {signed(avgScoreDelta)}</>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded bg-ink-100 px-3 py-1 font-mono text-[11px] text-ink-800 dark:bg-ink-900 dark:text-ink-200">
              #{runBLabel}
              {dateB && <span className="opacity-60">· {dateB}</span>}
              <span className="opacity-40">↔</span>
              #{runALabel}
              {dateA && <span className="opacity-60">· {dateA}</span>}
            </span>
            <Button variant="outline" asChild>
              <Link href={`/projects/${projectSlug}/compare`}>Change range</Link>
            </Button>
          </div>
        </div>
      </section>

      {/* A partial run has no overall grade: the message says how much of it was
          audited, with a link to each domain that was not. */}
      {partialRuns.map(({ run, slug, label }) => (
        <div key={run.id} className="space-y-1.5">
          <p className="font-mono text-[11px] text-muted-foreground">Run #{label}</p>
          <CoverageNotice
            coverage={run.coverage}
            hrefFor={(domain) =>
              `/projects/${projectSlug}/runs/${slug}/domains/${domain.toLowerCase()}`
            }
          />
        </div>
      ))}

      {/* When the run has no reconcile lineage for this pair, new/
          resolved come from a title match, which can double-count a reworded
          finding. Say so instead of letting the numbers read as exact. A domain
          that one run did not audit also changes what the counts mean. */}
      {(payload.classification === "legacy" || countNotes.length > 0) && (
        <div className="space-y-1.5 rounded-[10px] border border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
          {payload.classification === "legacy" && (
            <p>
              Compared by title — this run has no lineage data, so a reworded finding
              can appear as both new and resolved.
            </p>
          )}
          {countNotes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}

      {/* Summary tiles */}
      <div className="grid gap-3 md:grid-cols-4">
        <CompareSummaryTile
          label="Overall grade"
          value={
            overallComparable ? (
              <span className="flex items-center gap-2">
                <GradePill grade={previousRun.overallGrade} size="md" />
                <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
                <GradePill grade={currentRun.overallGrade} size="md" />
                {!mixedGradingModel && overallDelta !== 0 && (
                  <span
                    className={cn(
                      "ml-1 font-mono text-[12px] font-semibold tabular-nums",
                      overallDelta > 0 ? "text-grade-a" : "text-severity-critical"
                    )}
                  >
                    {overallDelta > 0 ? "▲" : "▼"} {signed(overallDelta)}
                  </span>
                )}
              </span>
            ) : (
              "Not comparable"
            )
          }
          sub={
            overallComparable
              ? `${previousRun.overallGrade} → ${currentRun.overallGrade}`
              : `#${runBLabel}: ${overallGradeText(previousRun)} · #${runALabel}: ${overallGradeText(currentRun)}`
          }
        />
        <CompareSummaryTile
          label="Findings"
          value={
            <span className="flex items-baseline gap-2 tabular-nums">
              {payload.summary.newCount + payload.summary.resolvedCount}
              {payload.summary.resolvedCount > 0 && (
                <span className="font-mono text-[13px] text-grade-a">
                  −{payload.summary.resolvedCount}
                </span>
              )}
            </span>
          }
          sub={changedScope(payload, auditedInBothCount)}
        />
        <CompareSummaryTile
          label="New findings"
          value={
            <span className="text-severity-critical tabular-nums">
              {payload.summary.newCount > 0
                ? `+${payload.summary.newCount}`
                : 0}
            </span>
          }
          sub="introduced in current run"
        />
        <CompareSummaryTile
          label="Resolved"
          value={
            <span className="text-grade-a tabular-nums">
              {payload.summary.resolvedCount}
            </span>
          }
          sub="fixed since previous run"
        />
      </div>

      {/* Domain diff table */}
      <Section
        title="By domain"
        hint="click any row to drill in"
        action={
          <span className="font-mono text-[11px] text-muted-foreground">
            Sort: biggest change ▾
          </span>
        }
        contentClassName="p-0"
      >
        <CompareDiffTable
          rows={rows}
          runALabel={`#${runALabel}`}
          runBLabel={`#${runBLabel}`}
          mixedGradingModel={mixedGradingModel}
        />
      </Section>

      {/* Score trend */}
      {!mixedGradingModel ? (
        <Section
          title="Score over all runs"
          hint="full history"
          action={
            avgScoreDelta === null ? undefined : (
              <span
                className={cn(
                  "font-mono text-[11px]",
                  avgScoreDelta > 0
                    ? "text-grade-a"
                    : avgScoreDelta < 0
                      ? "text-severity-critical"
                      : "text-muted-foreground"
                )}
              >
                {signed(avgScoreDelta)} avg domain delta
              </span>
            )
          }
        >
          <ScoreTrend
            runs={[
              {
                id: previousRun.id,
                runNumber: 1,
                score: overallScore(previousRun),
              },
              {
                id: currentRun.id,
                runNumber: 2,
                score: overallScore(currentRun),
              },
            ]}
            refinementStatusByRunId={
              new Map<string, AuditRefinementStatus | null>(refinementEntries)
            }
          />
        </Section>
      ) : (
        <Section title="Score over all runs" hint="full history">
          <div className="rounded-[10px] border border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
            Trend is hidden because the grading scale changed between these runs.
          </div>
        </Section>
      )}
    </div>
  );
}

const MAX_NAMED_DOMAINS = 3;

function domainLabel(domain: string): string {
  return DOMAIN_META[domain]?.label ?? domain;
}

/** The domains as a phrase. The table lists them all, so a long list stops at three. */
function nameDomains(changes: GradeChange[]): string {
  const labels = changes.map(({ domain }) => domainLabel(domain));
  const named = labels.slice(0, MAX_NAMED_DOMAINS);
  const more = labels.length - named.length;
  const parts = more > 0 ? [...named, `${more} more`] : named;
  return parts.length === 1
    ? parts[0]
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** A domain has a grade only in a run that audited it. */
function auditedInBoth(change: GradeChange): boolean {
  return change.currentGrade !== null && change.previousGrade !== null;
}

/** The average score change over the domains that both runs audited, or null with none. */
function averageScoreDelta(changes: GradeChange[]): number | null {
  const deltas = changes.flatMap((change) =>
    change.currentGrade === null || change.previousGrade === null
      ? []
      : [
          (change.currentScore ?? gradeToScore(change.currentGrade)) -
            (change.previousScore ?? gradeToScore(change.previousGrade)),
        ]
  );
  if (deltas.length === 0) return null;
  return Math.round(deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length);
}

/** The biggest change first, then the rows without a change to show. */
function byBiggestChange(a: CompareDiffRow, b: CompareDiffRow): number {
  if (a.delta === null || b.delta === null) {
    return Number(a.delta === null) - Number(b.delta === null);
  }
  return Math.abs(b.delta) - Math.abs(a.delta);
}

function overallScore(run: ComparedRun): number | null {
  return run.overallGrade === null ? null : gradeToScore(run.overallGrade);
}

function overallGradeText(run: ComparedRun): string {
  if (run.overallGrade !== null) return run.overallGrade;
  return run.coverage && !run.coverage.complete ? "partial audit" : "no grade";
}

/** What the "Findings" tile counts over. */
function changedScope(payload: ComparePayload, auditedInBothCount: number): string {
  if (auditedInBothCount === payload.gradeChanges.length) return "changed across all domains";
  if (payload.classification === "lineage") return "changed between the runs";
  return `changed in the ${auditedInBothCount} ${auditedInBothCount === 1 ? "domain" : "domains"} both runs audited`;
}

/**
 * What the counts of new and resolved findings mean for a domain that one of the
 * runs did not audit. The title comparison leaves such a domain out. With lineage,
 * a finding counts as resolved only when the re-check read the code.
 */
function findingCountNotes(payload: ComparePayload, runALabel: string, runBLabel: string): string[] {
  if (payload.classification !== "lineage") {
    const leftOut = payload.gradeChanges.filter((change) => !auditedInBoth(change));
    return [
      `New and resolved count only the domains that both runs audited. Left out: ${nameDomains(leftOut)}.`,
    ];
  }

  const noResult = payload.gradeChanges.filter(
    ({ currentOutcome }) => currentOutcome === null || currentOutcome === "MISSING"
  );
  const failed = payload.gradeChanges.filter(({ currentOutcome }) => currentOutcome === "FAILED");
  const newlyAudited = payload.gradeChanges.filter(
    ({ currentOutcome, previousOutcome }) =>
      currentOutcome === "EVALUATED" && previousOutcome !== "EVALUATED"
  );
  const notes: string[] = [];
  if (noResult.length > 0) {
    notes.push(
      `Run #${runALabel} has no result for ${nameDomains(noResult)}, so ${noResult.length === 1 ? "its" : "their"} earlier findings count neither as new nor as resolved.`
    );
  }
  if (failed.length > 0) {
    notes.push(
      `The audit of ${nameDomains(failed)} did not finish in run #${runALabel}, so a finding there counts as resolved only after a re-check.`
    );
  }
  if (newlyAudited.length > 0) {
    notes.push(
      `Run #${runBLabel} did not audit ${nameDomains(newlyAudited)}, so older problems there can count as new.`
    );
  }
  return notes;
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function shortRunId(id: string | undefined): string {
  if (!id) return "—";
  return id.slice(-5);
}

function formatShortDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
