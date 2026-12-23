"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notFound, useParams } from "next/navigation";
import { toast } from "sonner";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { ChipCountsNote } from "@/components/redesign/findings/chip-counts-note";
import { DownloadFindingsButton } from "@/components/redesign/projects/download-findings-button";
import { SeverityBreakdown } from "@/components/redesign/primitives/severity-breakdown";
import { RunBreadcrumb } from "@/components/redesign/primitives/run-breadcrumb";
import { Section } from "@/components/redesign/primitives/section";
import {
  DomainFindingsGroup,
  type DomainFindingData,
} from "@/components/redesign/findings/domain-findings-group";
import { useSidebar } from "@/components/redesign";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import { notAuditedReason, type RunCoverage } from "@/lib/audit/coverage-message";
import { DOMAIN_META, DOMAIN_ORDER } from "@/lib/domain-labels";
import type { CleanupEffort } from "@/lib/findings/grade";
import type { LiveGrade } from "@/lib/findings/live-grade";
import { scrollBehavior } from "@/lib/reduced-motion";
import { gradeBearingCountsFromFindings } from "@/lib/redesign/aggregate-severity";
import {
  changedAuditorSeverity,
  effectiveSeverity,
  gradeRank,
  normalizeSeverity,
  sortBySeverityWorstFirst,
} from "@/lib/redesign/severity";
import { cn } from "@/lib/utils";

interface AuditResult {
  id: string;
  domainFailed: boolean;
  // The public failure text of a failed domain; null when the run stored none.
  failureReason?: string | null;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  summary?: string | null;
  score: number | null;
  auditPrompt: { domain: string; name: string };
}

interface RunDetail {
  id: string;
  runNumber?: number | null;
  status: string;
  createdAt: string;
  completedAt: string | null;
  branch?: string | null;
  project: {
    id: string;
    name: string;
    repoType: string;
    repoPath: string;
    branch: string;
  };
  results: AuditResult[];
  coverage?: RunCoverage | null;
  liveGrade?: LiveGrade | null;
}

interface Finding {
  id: string;
  severity: string;
  reviewedSeverity?: string | null;
  visibleInReport?: boolean;
  status: string;
  title: string;
  description: string;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  findingRef: string | null;
  category: string;
  lineageStatus?: string | null;
  firstSeenAt?: string | null;
  occurrenceCount?: number | null;
  source: "LLM" | "STATIC_ANALYZER";
  analyzerRun: {
    analyzerId: string;
    analyzerVersion: string;
  } | null;
  auditResultId: string;
  auditResult: { auditPrompt: { domain: string } };
}

const filters = ["all", "critical", "high", "medium", "low", "info"] as const;
type FilterKey = (typeof filters)[number];

const PAGE_SIZE = 100;
const MAX_PAGES = 100;

export default function AllFindingsPage() {
  const params = useParams<{ runSlug: string }>();
  const { projectSlug, resolveRunId } = useProjectRoute();
  const runId = resolveRunId(params.runSlug);
  const { setContext } = useSidebar();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [loadedFindings, setLoadedFindings] = useState<Finding[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState<FilterKey>("all");
  // Sub-tag filter (the legacy sub-tag in Finding.category), orthogonal
  // to the severity filter above — "all" means no sub-tag restriction.
  const [subtagFilter, setSubtagFilter] = useState<string>("all");
  const [openId, setOpenId] = useState<string | null>(null);

  const fetchRun = useCallback(
    async (signal: AbortSignal) => {
      const res = await fetch(`/api/runs/${runId}`, { signal });
      if (!res.ok) throw new Error(`Run fetch failed (${res.status})`);
      if (!signal.aborted) setRun(await res.json());
    },
    [runId],
  );

  const fetchAllFindings = useCallback(
    async (signal: AbortSignal) => {
      const collected: Finding[] = [];
      let page = 1;
      // Defensive cap: PAGE_SIZE * MAX_PAGES findings is far beyond any real run,
      // so a too-large `total` from the API can't spin the loop forever.
      while (page <= MAX_PAGES) {
        const url = new URL(`/api/runs/${runId}/findings`, window.location.origin);
        url.searchParams.set("page", String(page));
        url.searchParams.set("limit", String(PAGE_SIZE));
        const res = await fetch(url.toString(), { signal });
        if (!res.ok) break;
        const json = await res.json();
        const data: Finding[] = json.data ?? [];
        collected.push(...data);
        const total: number = json.pagination?.total ?? collected.length;
        if (collected.length >= total || data.length === 0) break;
        page += 1;
      }
      if (!signal.aborted) setLoadedFindings(collected);
    },
    [runId],
  );

  // The run lists one result per domain, the newest. A domain that was re-audited
  // with another prompt keeps an older result too: its findings are not in the
  // export, the counts or the grade, so they are not on this page either.
  const findings = useMemo(() => {
    const resultIds = new Set(run?.results.map((result) => result.id));
    return loadedFindings.filter((finding) => resultIds.has(finding.auditResultId));
  }, [run, loadedFindings]);

  useEffect(() => {
    const ctrl = new AbortController();
    (async () => {
      try {
        await Promise.all([fetchRun(ctrl.signal), fetchAllFindings(ctrl.signal)]);
      } catch {
        // Aborted fetches reject on unmount/navigation — those we ignore.
        // A genuine fetch/network failure surfaces as an inline error + toast
        // so the user isn't left staring at a blank page.
        if (!ctrl.signal.aborted) {
          setError(true);
          toast.error("Couldn't load findings");
        }
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [fetchRun, fetchAllFindings]);

  // The scroll is deferred to the next frame so the filter resets above have
  // rendered the row. Held in a ref so unmount can cancel it — an escaped
  // frame would run against a torn-down document.
  const scrollFrameRef = useRef<number | null>(null);
  // The hash that already moved focus. The load effect below runs again
  // whenever the findings count changes; it scrolls again but must not pull
  // focus back from the control the user is on. A hashchange or a sidebar pick
  // is a new request.
  const focusedHashRef = useRef<string | null>(null);

  const scrollToFinding = useCallback((hashId: string) => {
    // A deep-linked finding may be hidden by a previously-applied severity or
    // sub-tag filter; reset both to "all" so the row exists for scrollIntoView
    // to reach.
    setFilter("all");
    setSubtagFilter("all");
    setOpenId(hashId);
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
    }
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      const target = document.getElementById(`finding-${hashId}`);
      if (!target) return;
      target.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
      // A link to a finding lands the keyboard on it, not on the sidebar link
      // that was clicked. The scroll above already ran: no second one.
      if (focusedHashRef.current === hashId) return;
      focusedHashRef.current = hashId;
      target.querySelector<HTMLElement>("button[aria-expanded]")?.focus({ preventScroll: true });
    });
  }, []);

  const scrollToHash = useCallback(() => {
    const hashId = window.location.hash.replace(/^#finding-/, "");
    if (hashId) scrollToFinding(hashId);
  }, [scrollToFinding]);

  const handleHashChange = useCallback(() => {
    focusedHashRef.current = null;
    scrollToHash();
  }, [scrollToHash]);

  // The sidebar calls this on a finding link. The link navigates with
  // history.pushState, which fires no hashchange.
  const selectFinding = useCallback(
    (findingId: string) => {
      focusedHashRef.current = null;
      scrollToFinding(findingId);
    },
    [scrollToFinding]
  );

  useEffect(() => {
    if (findings.length === 0) return;
    // Once on load (findings need a tick to render), then on every later hash
    // change — e.g. clicking a finding in the sidebar after the list is up.
    const handle = window.setTimeout(scrollToHash, 100);
    window.addEventListener("hashchange", handleHashChange);
    return () => {
      window.clearTimeout(handle);
      window.removeEventListener("hashchange", handleHashChange);
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
    };
  }, [findings.length, scrollToHash, handleHashChange]);

  useEffect(() => {
    setContext({
      kind: "findings",
      items: findings.map((finding) => ({
        id: finding.id,
        severity: effectiveSeverity(finding),
        title: finding.title,
        href: `#finding-${finding.id}`,
      })),
      activeFindingId: openId ?? undefined,
      onSelectFinding: selectFinding,
    });
    return () => setContext({ kind: null });
  }, [findings, openId, selectFinding, setContext]);

  // The filter and the order read the reviewed severity, like the severity mix.
  const visibleFindings = useMemo(
    () =>
      sortBySeverityWorstFirst(
        findings.filter((finding) => {
          const severityMatch =
            filter === "all"
              ? true
              : normalizeSeverity(effectiveSeverity(finding)) === filter;
          const subtagMatch =
            subtagFilter === "all" ? true : finding.category === subtagFilter;
          return severityMatch && subtagMatch;
        }),
        effectiveSeverity,
      ),
    [filter, subtagFilter, findings],
  );

  // Chips are data-driven — only categories actually present in
  // this run's findings, filtered through DOMAIN_META so "General" and free-text
  // static-analyzer categories never surface as a chip. Counts are over the full
  // (unfiltered) finding set, mirroring the severity chips above.
  const subtagChips = useMemo(() => {
    const counts = new Map<string, number>();
    for (const finding of findings) {
      if (!DOMAIN_META[finding.category]) continue;
      counts.set(finding.category, (counts.get(finding.category) ?? 0) + 1);
    }
    return DOMAIN_ORDER.filter((domain) => counts.has(domain)).map((domain) => ({
      category: domain,
      label: DOMAIN_META[domain].label,
      count: counts.get(domain) ?? 0,
    }));
  }, [findings]);

  // The filter chips and the severity mix count one set: the grade-bearing
  // findings at their reviewed severity. Those are the rows of the Active tier.
  const counts = useMemo(() => gradeBearingCountsFromFindings(findings), [findings]);
  const liveCounts = run?.liveGrade?.overall.counts;
  const gradedCounts = liveCounts ?? counts;
  const filterCounts: Record<FilterKey, number> = {
    all: counts.critical + counts.high + counts.medium + counts.low + counts.info,
    critical: counts.critical,
    high: counts.high,
    medium: counts.medium,
    low: counts.low,
    info: counts.info,
  };
  const filterLabels: Record<FilterKey, string> = {
    all: "All",
    critical: "Critical",
    high: "High",
    medium: "Medium",
    low: "Low",
    info: "Info",
  };

  const groups = useMemo(() => {
    if (!run) {
      return [] as Array<{
        domain: string;
        grade: string | null;
        cleanupEffort: CleanupEffort | null;
        summary: string | null;
        notAudited: string | null;
        findings: DomainFindingData[];
      }>;
    }
    const failedDomains = new Set(
      run.results.filter((result) => result.domainFailed).map((result) => result.auditPrompt.domain),
    );
    const byDomain = new Map<string, DomainFindingData[]>();
    for (const finding of visibleFindings) {
      const domain = finding.auditResult.auditPrompt.domain;
      const list = byDomain.get(domain) ?? [];
      list.push(toDomainFinding(finding, !failedDomains.has(domain)));
      byDomain.set(domain, list);
    }
    const knownDomains = new Set(DOMAIN_ORDER);

    const rows = run.results
      .filter(({ auditPrompt: { domain } }) => knownDomains.has(domain) || byDomain.has(domain))
      .map((result) => {
        const { domain } = result.auditPrompt;
        // Per-domain header grade/effort derive from the live set. A domain whose
        // audit did not finish has neither, even with static findings.
        const live = result.domainFailed ? undefined : run.liveGrade?.domains[result.id];
        return {
          domain,
          grade: result.domainFailed ? null : live?.grade ?? result.grade,
          cleanupEffort: result.domainFailed
            ? null
            : live?.cleanupEffort ?? result.cleanupEffort ?? null,
          // An older version stored a summary on a failed domain too. It would
          // describe an audit that did not finish.
          summary: result.domainFailed ? null : result.summary ?? null,
          notAudited: result.domainFailed
            ? notAuditedReason("FAILED", result.failureReason ?? null)
            : null,
          findings: byDomain.get(domain) ?? [],
        };
      })
      .filter(
        (row) => (filter === "all" && subtagFilter === "all") || row.findings.length > 0,
      );

    // The domains without a grade come first, then the worst grades.
    const rank = (grade: string | null) => (grade === null ? -1 : gradeRank(grade));
    rows.sort((a, b) => {
      const rankDelta = rank(a.grade) - rank(b.grade);
      if (rankDelta !== 0) return rankDelta;
      const labelA = DOMAIN_META[a.domain]?.label ?? a.domain;
      const labelB = DOMAIN_META[b.domain]?.label ?? b.domain;
      return labelA.localeCompare(labelB);
    });
    return rows;
  }, [run, visibleFindings, filter, subtagFilter]);

  if (!runId) notFound();
  if (loading) {
    return (
      <LoadingSkeleton
        label="Loading findings"
        className="h-80 animate-pulse rounded-[12px] bg-muted"
      />
    );
  }
  if (error || !run) {
    return (
      <div className="rounded-[12px] border bg-card py-12 text-center text-sm text-muted-foreground">
        Couldn&apos;t load this run&apos;s findings. Check your connection and{" "}
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="text-foreground underline underline-offset-2 hover:opacity-80"
        >
          retry
        </button>
        .
      </div>
    );
  }

  const runDateShort = formatRunDate(run.createdAt);
  const partialCoverage =
    run.status === "COMPLETED" && run.coverage && !run.coverage.complete ? run.coverage : null;
  const completedOrEmpty = run.status === "COMPLETED" && run.results.length > 0;

  return (
    <div className="space-y-4">
      <section className="rounded-[16px] border bg-card p-6">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0">
            <RunBreadcrumb
              projectName={run.project.name}
              projectSlug={projectSlug}
              runSlug={params.runSlug}
              runNumber={run.runNumber}
              runDate={runDateShort}
              current="All findings"
              className="mb-2"
            />
            <h1 className="text-3xl font-semibold tracking-tight">All findings</h1>
            <p className="mt-1 font-mono text-[12px] text-muted-foreground">
              <span className="text-foreground">{findings.length}</span> findings
              <span className="mx-1.5 opacity-40">·</span>
              {run.coverage?.planned ?? groups.length} domains
              {runDateShort && (
                <>
                  <span className="mx-1.5 opacity-40">·</span>
                  {runDateShort}
                </>
              )}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {completedOrEmpty && (
              <DownloadFindingsButton
                runId={run.id}
                size="default"
                partialArchive={partialCoverage !== null}
              />
            )}
          </div>
        </div>
        <CoverageNotice
          coverage={partialCoverage}
          hrefFor={(domain) =>
            `/projects/${projectSlug}/runs/${params.runSlug}/domains/${domain.toLowerCase()}`
          }
          className="mt-4"
        />
      </section>

      <Section
        title="Severity mix · all domains"
        hint={`${findings.length} findings${runDateShort ? ` · ${runDateShort}` : ""}`}
      >
        <SeverityBreakdown counts={gradedCounts} />
      </Section>

      <div className="flex flex-wrap items-center gap-2 rounded-[10px] border bg-card p-3">
        {filters.map((item) => {
          const active = filter === item;
          return (
            <button
              key={item}
              type="button"
              aria-pressed={active}
              onClick={() => setFilter(item)}
              className={cn(
                "rounded-[6px] px-2.5 py-1 font-mono text-[11px] font-medium transition-colors",
                active
                  ? "bg-amber-500 text-ink-1000"
                  : "bg-muted text-foreground/70 hover:bg-muted/70",
              )}
            >
              {filterLabels[item]}{" "}
              {/* The chip's own text colour: it passes 4.5:1 on both chip
                  backgrounds. Opacity on the count did not. */}
              <span className="font-normal">({filterCounts[item]})</span>
            </button>
          );
        })}
        <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">
          click any row to inspect →
        </span>
        {findings.length > filterCounts.all && <ChipCountsNote className="basis-full" />}
      </div>

      {subtagChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-[10px] border bg-card p-3">
          <button
            type="button"
            aria-pressed={subtagFilter === "all"}
            onClick={() => setSubtagFilter("all")}
            className={cn(
              "rounded-[6px] px-2.5 py-1 font-mono text-[11px] font-medium transition-colors",
              subtagFilter === "all"
                ? "bg-amber-500 text-ink-1000"
                : "bg-muted text-foreground/70 hover:bg-muted/70",
            )}
          >
            All sub-tags <span className="font-normal">({findings.length})</span>
          </button>
          {subtagChips.map((chip) => {
            const active = subtagFilter === chip.category;
            return (
              <button
                key={chip.category}
                type="button"
                aria-pressed={active}
                onClick={() => setSubtagFilter(chip.category)}
                className={cn(
                  "rounded-[6px] px-2.5 py-1 font-mono text-[11px] font-medium transition-colors",
                  active
                    ? "bg-amber-500 text-ink-1000"
                    : "bg-muted text-foreground/70 hover:bg-muted/70",
                )}
              >
                {chip.label} <span className="font-normal">({chip.count})</span>
              </button>
            );
          })}
        </div>
      )}

      {findings.length === 0 ? (
        <div
          role="status"
          className="rounded-[12px] border bg-card py-12 text-center text-sm text-muted-foreground"
        >
          No findings in this run.
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((group) => (
            <DomainFindingsGroup
              key={group.domain}
              domain={group.domain}
              grade={group.grade}
              cleanupEffort={group.cleanupEffort}
              summary={group.summary}
              notAudited={group.notAudited}
              findings={group.findings}
              project={run.project}
              runBranch={run.branch ?? null}
              openId={openId}
              onToggle={(id) => setOpenId(openId === id ? null : id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function toDomainFinding(finding: Finding, domainEvaluated: boolean): DomainFindingData {
  const sev = normalizeSeverity(effectiveSeverity(finding));
  const scoreImpact =
    sev === "critical" ? 12 : sev === "high" ? 8 : sev === "medium" ? 4 : sev === "low" ? 2 : 1;
  const filePath = finding.filePath
    ? finding.lineNumber
      ? `${finding.filePath}:${finding.lineNumber}`
      : finding.filePath
    : null;
  return {
    id: finding.id,
    ref: finding.findingRef,
    severity: effectiveSeverity(finding),
    auditorSeverity: changedAuditorSeverity(finding),
    status: finding.status,
    title: finding.title,
    description: finding.description,
    filePath,
    rawFilePath: finding.filePath,
    lineNumber: finding.lineNumber,
    codeSnippet: finding.codeSnippet,
    suggestion: finding.suggestion,
    category: finding.category,
    lineageStatus: finding.lineageStatus,
    firstSeenAt: finding.firstSeenAt,
    occurrenceCount: finding.occurrenceCount,
    effort: "Medium",
    // A domain without a score has no points to win back.
    scoreImpact: domainEvaluated ? scoreImpact : null,
    history: [{ run: "Current run", status: finding.status }],
    source: finding.source,
    analyzerRun: finding.analyzerRun,
  };
}

function formatRunDate(iso: string): string {
  const d = new Date(iso);
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}
