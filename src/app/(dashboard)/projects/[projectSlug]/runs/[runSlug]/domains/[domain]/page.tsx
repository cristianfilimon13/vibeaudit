"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { captureException } from "@sentry/nextjs";
import Link from "next/link";
import { notFound, useParams } from "next/navigation";
import { Loader2, Play } from "lucide-react";
import { toast } from "sonner";
import {
  parseRetryAfterSeconds,
  tooManyAttemptsMessage,
  useRetryAfter,
} from "@/hooks/use-retry-after";
import { NotAuditedNotice } from "@/components/audit/not-audited-notice";
import { EmptyActiveNotice } from "@/components/findings/empty-active-notice";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { AuditorSummary } from "@/components/redesign/findings/auditor-summary";
import { ChipCountsNote } from "@/components/redesign/findings/chip-counts-note";
import { CompareAuditsButton } from "@/components/redesign/primitives/compare-audits-button";
import { DownloadFindingsButton } from "@/components/redesign/projects/download-findings-button";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { gradedCount, SeverityBreakdown } from "@/components/redesign/primitives/severity-breakdown";
import { FindingRow, type FindingRowData } from "@/components/redesign/primitives/finding-row";
import type { FindingReauditLabel } from "@/components/findings/finding-reaudit-badge";
import { DomainAuditState } from "@/components/redesign/primitives/domain-audit-state";
import { ReauditFailedBanner } from "@/components/redesign/primitives/reaudit-failed-banner";
import { RunBreadcrumb } from "@/components/redesign/primitives/run-breadcrumb";
import { Section } from "@/components/redesign/primitives/section";
import { useDomainAuditPhase } from "@/hooks/use-domain-audit-phase";
import { notAuditedReason, type RunCoverage } from "@/lib/audit/coverage-message";
import { isTerminalStatus } from "@/lib/audit/run-statuses";
import type { AuditRunStatus } from "@/generated/prisma";
import type {
  DomainFindingLabel,
  DomainFindingLabelsResponse,
  DomainHistoryResponse,
} from "@/lib/audit/domain-match/compare-types";
import { DOMAIN_META } from "@/lib/domain-labels";
import { scrollBehavior } from "@/lib/reduced-motion";
import { buildSourceLink } from "@/lib/redesign/source-link";
import { gradeBearingCountsFromFindings } from "@/lib/redesign/aggregate-severity";
import { groupIntoTiers } from "@/lib/findings/tiers";
import type { LiveGrade } from "@/lib/findings/live-grade";
import type { MarkOrigin } from "@/lib/findings/mark-origin";
import {
  changedAuditorSeverity,
  effectiveSeverity,
  infoCount,
  normalizeSeverity,
  sortBySeverityWorstFirst,
} from "@/lib/redesign/severity";
import { useSidebar } from "@/components/redesign";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import { cn } from "@/lib/utils";
import { HiddenCounter } from "@/components/redesign/primitives/hidden-counter";
import { MarkAsAcceptedRiskModal } from "@/components/accepted-risks/mark-as-accepted-risk-modal";
import { toastGithubAccessRefusal } from "@/components/redesign/projects/disconnected-banner";

interface AuditResult {
  id: string;
  grade: string | null;
  score: number | null;
  // The public failure text of a failed domain; null when the run stored none.
  failureReason?: string | null;
  durationMs: number | null;
  createdAt: string;
  summary?: string | null;
  auditPrompt: { domain: string; name: string };
  severityCounts: {
    CRITICAL: number;
    HIGH: number;
    MEDIUM: number;
    LOW: number;
    INFO: number;
  };
  hiddenCount?: number;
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
    // `/api/runs/[id]` counts only the project's COMPLETED runs.
    _count: { auditRuns: number };
  };
  results: AuditResult[];
  // Which domains of the run have a valid result.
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
  lineageStatus?: string | null;
  firstSeenAt?: string | null;
  occurrenceCount?: number | null;
  markMovedFrom: MarkOrigin | null;
  source: "LLM" | "STATIC_ANALYZER";
  analyzerRun: {
    analyzerId: string;
    analyzerVersion: string;
    status: string;
    durationMs: number | null;
  } | null;
  recheck?: {
    verdict: string;
    evidence: { file: string; line?: number; quote: string } | null;
    reasoning: string;
    note: boolean;
    at: string;
    trigger: string;
    failed?: true;
  } | null;
}

const filters = ["all", "critical", "high", "medium", "low", "info"] as const;
const sourceFilters = ["all", "llm", "static"] as const;

export default function DomainDetailPage() {
  const params = useParams<{ runSlug: string; domain: string }>();
  const domain = params.domain.toUpperCase();
  const { projectId, projectSlug, resolveRunId, githubAppEnabled } = useProjectRoute();
  const runId = resolveRunId(params.runSlug);
  const historyUrl = runId
    ? `/api/runs/${encodeURIComponent(runId)}/domains/${encodeURIComponent(domain)}/history`
    : null;
  const labelsUrl = runId
    ? `/api/runs/${encodeURIComponent(runId)}/domains/${encodeURIComponent(domain)}/finding-labels`
    : null;
  const { setContext } = useSidebar();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [findings, setFindings] = useState<Finding[]>([]);
  // A failed findings request must not read as "this domain has no findings".
  const [findingsLoadFailed, setFindingsLoadFailed] = useState(false);
  // Only the latest findings request may write the list or the error. An
  // older request that ends later (a double retry, a refetch) is stale.
  const findingsRequestRef = useRef(0);
  const [historyAvailableFor, setHistoryAvailableFor] = useState<string | null>(null);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  // Keyed by the URL they came from, so another domain's labels never show.
  const [findingLabels, setFindingLabels] = useState<{
    url: string;
    labels: DomainFindingLabelsResponse["labels"];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<(typeof filters)[number]>("all");
  const [sourceFilter, setSourceFilter] =
    useState<(typeof sourceFilters)[number]>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const [reauditing, setReauditing] = useState(false);
  const { secondsLeft, coolingDown, start: startCooldown } = useRetryAfter();
  const [recheckingId, setRecheckingId] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [acceptRiskFindingId, setAcceptRiskFindingId] = useState<string | null>(null);

  // The two loaders write state only in promise callbacks, not after an
  // `await`: an effect calls them, and the react-hooks lint counts a setState
  // after an `await` as synchronous.
  const fetchRun = useCallback(
    () =>
      fetch(`/api/runs/${runId}`)
        .then(async (res) => {
          if (res.ok) setRun(await res.json());
        })
        .finally(() => setLoading(false)),
    [runId]
  );

  const fetchFindings = useCallback(() => {
    const request = ++findingsRequestRef.current;
    const url = new URL(`/api/runs/${runId}/findings`, window.location.origin);
    url.searchParams.set("domain", domain);
    url.searchParams.set("limit", "200");
    if (sourceFilter === "llm") url.searchParams.set("source", "LLM");
    if (sourceFilter === "static") url.searchParams.set("source", "STATIC_ANALYZER");
    return fetch(url.toString())
      .then(async (res) => {
        if (request !== findingsRequestRef.current) return;
        if (!res.ok) {
          // The server already logged the error. The page shows the failure.
          setFindingsLoadFailed(true);
          return;
        }
        const json = await res.json();
        if (request !== findingsRequestRef.current) return;
        setFindings(json.data);
        setFindingsLoadFailed(false);
      })
      .catch((error: unknown) => {
        captureException(error);
        if (request === findingsRequestRef.current) setFindingsLoadFailed(true);
      });
  }, [domain, runId, sourceFilter]);

  useEffect(() => {
    fetchRun();
    fetchFindings();
  }, [fetchRun, fetchFindings]);

  useEffect(() => {
    if (!historyUrl) return;

    const controller = new AbortController();
    const { signal } = controller;

    async function fetchHistory(url: string) {
      let hasHistory = false;
      try {
        const response = await fetch(url, { signal });
        if (response.ok) {
          const data: DomainHistoryResponse = await response.json();
          hasHistory = Array.isArray(data?.history) && data.history.length > 0;
        }
      } catch (error) {
        if (!signal.aborted) captureException(error);
      }
      if (!signal.aborted) setHistoryAvailableFor(hasHistory ? url : null);
    }

    void fetchHistory(historyUrl);
    return () => controller.abort();
  }, [historyUrl, historyRefresh]);

  // New / Still there on each finding, read from the stored re-audit matches.
  // A failed request shows no label: the findings stand without them.
  useEffect(() => {
    if (!labelsUrl) return;

    const controller = new AbortController();
    const { signal } = controller;

    async function fetchLabels(url: string) {
      let labels: DomainFindingLabelsResponse["labels"] = {};
      try {
        const response = await fetch(url, { signal });
        if (response.ok) {
          const data: DomainFindingLabelsResponse = await response.json();
          labels = data?.labels ?? {};
        }
      } catch (error) {
        if (!signal.aborted) captureException(error);
      }
      if (!signal.aborted) setFindingLabels({ url, labels });
    }

    void fetchLabels(labelsUrl);
    return () => controller.abort();
  }, [labelsUrl, historyRefresh]);

  // The hash that already moved focus. The effect below runs again whenever
  // the findings count changes (a source filter, a refetch); it scrolls again
  // but must not pull focus back from the control the user is on. A pick in
  // the sidebar is a new request.
  const focusedHashRef = useRef<string | null>(null);
  const scrollTimerRef = useRef<number | null>(null);

  // Opens the finding, then scrolls to it once it has a tick to render.
  const showFinding = useCallback((findingId: string) => {
    setOpenId(findingId);
    if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = null;
      const target = document.getElementById(`finding-${findingId}`);
      if (!target) return;
      target.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
      // A link to a finding lands the keyboard on it, not on the sidebar link
      // that was clicked. The scroll above already ran: no second one.
      if (focusedHashRef.current === findingId) return;
      focusedHashRef.current = findingId;
      target.querySelector<HTMLElement>("button[aria-expanded]")?.focus({ preventScroll: true });
    }, 100);
  }, []);

  // The sidebar calls this on a finding link. The link navigates with
  // history.pushState: no hashchange, and the findings count stays. The
  // sidebar lists every finding, so the severity filter goes back to "all":
  // a filtered-out finding has no row to open.
  const selectFinding = useCallback(
    (findingId: string) => {
      focusedHashRef.current = null;
      setFilter("all");
      showFinding(findingId);
    },
    [showFinding]
  );

  // A `#finding-<id>` in the URL opens that finding. Only the browser has the
  // hash, so this reads it after mount, and again when the list changes size.
  // The open goes through a timer, like the scroll in `showFinding`, so the
  // effect itself sets no state.
  useEffect(() => {
    const hashId = window.location.hash.replace(/^#finding-/, "");
    if (!hashId) return;
    const timer = window.setTimeout(() => showFinding(hashId), 0);
    return () => window.clearTimeout(timer);
  }, [findings.length, showFinding]);

  useEffect(
    () => () => {
      if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    },
    []
  );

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

  const result = run?.results.find((item) => item.auditPrompt.domain === domain);
  // Grade/score for this domain derive from the live (active) set. There is no
  // fallback to the stored grade: it can belong to an audit that did not finish.
  const liveDomain = result ? run?.liveGrade?.domains[result.id] : undefined;
  // Derive the display phase (running / results / not-audited / empty / failed)
  // from the authoritative signals so a domain mid-audit shows a loading state instead
  // of a black screen. Owns the single audit-one poll loop.
  const auditPhase = useDomainAuditPhase({
    projectId,
    // A failed re-audit shows only on the run it re-scored. The route's run id,
    // not the loaded run's: the first poll can answer before the run loads.
    runId: runId ?? null,
    domain,
    runStatus: run?.status ?? null,
    hasResult: !!result,
    notEvaluated:
      run?.coverage?.notEvaluated.find((entry) => entry.domain === domain)?.outcome ?? null,
    onComplete: () => {
      fetchRun();
      fetchFindings();
      setHistoryRefresh((refresh) => refresh + 1);
    },
    // Lightweight tick refresh: just the run, so run-all polling doesn't re-pull
    // findings every few seconds (findings load once the result lands).
    onPoll: () => {
      fetchRun();
    },
  });
  // The filter and the order read the reviewed severity, like the severity mix.
  const visibleFindings = useMemo(
    () =>
      sortBySeverityWorstFirst(
        findings.filter((finding) =>
          filter === "all" ? true : normalizeSeverity(effectiveSeverity(finding)) === filter
        ),
        effectiveSeverity
      ),
    [filter, findings]
  );
  const visibleTiers = groupIntoTiers(visibleFindings);
  const visibleTierSections = [
    { key: "active", label: "Active", findings: visibleTiers.active },
    { key: "accepted", label: "Accepted risk", findings: visibleTiers.accepted },
    { key: "falsePositive", label: "False positive", findings: visibleTiers.falsePositive },
    { key: "resolved", label: "Resolved / Fixed", findings: visibleTiers.resolved },
  ] as const;

  async function reAuditDomain() {
    setReauditing(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/audit-one`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The run on screen: it can be older than the project's latest run.
        body: JSON.stringify({ domain, runId }),
      });
      if (res.status === 429) {
        const seconds = parseRetryAfterSeconds(res);
        startCooldown(seconds);
        toast.error(tooManyAttemptsMessage(seconds));
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toastGithubAccessRefusal(data, "Could not start domain audit", { githubAppEnabled });
        return;
      }
      toast.success("Domain audit started");
      // A git source is re-audited at its last commit. The server
      // says so; show it.
      const data = await res.json().catch(() => null);
      if (data?.notice) toast.info(data.notice);
      // The audit-one poll loop now lives in useDomainAuditPhase.
      // retry() clears any captured error and (re)starts polling, so the page
      // flips to the running state and transitions to results when it finishes.
      auditPhase.retry();
    } finally {
      setReauditing(false);
    }
  }

  async function recheckFinding(id: string) {
    setRecheckingId(id);
    try {
      const res = await fetch(`/api/runs/${runId}/rescan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ findingIds: [id] }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        toastGithubAccessRefusal(data, "Could not re-check finding", { githubAppEnabled });
        return;
      }
      const recheck = data.results?.[0];
      // The finding changed while the check ran (the user marked it, for
      // one): the server kept that change, so the verdict did not land. A
      // failed check had no verdict: its failure shows below.
      if (data.skipped > 0 && !recheck?.failed) {
        toast.info("This finding changed during the re-check, so the verdict was not applied.");
        fetchRun();
        fetchFindings();
        return;
      }
      const verdict = recheck?.verdict;
      if (recheck?.failed) {
        toast.error("Re-check failed. The finding keeps its status.", {
          description: recheck.reasoning,
          duration: 12_000,
        });
      } else if (verdict === "FIXED") {
        toast.success("Verdict: FIXED");
      } else if (verdict === "STILL_PRESENT" || verdict === "PARTIALLY_FIXED") {
        toast.success(
          `Verdict: ${verdict}. Re-check only inspects this file — if you rewrote a big piece of code, re-run the full audit for this domain.`
        );
      } else {
        toast.success("Re-check complete");
      }
      // A git source is re-checked at its last commit. The server
      // says so; show it when the verdict says the fix is not there.
      if (data.notice && !recheck?.failed && verdict !== "FIXED") toast.info(data.notice);
      // Refresh the run too: the header grade is the live grade derived in
      // GET /api/runs/[id], so it only updates when fetchRun re-runs.
      fetchRun();
      fetchFindings();
    } finally {
      setRecheckingId(null);
    }
  }

  async function markFindingResolved(id: string) {
    setResolvingId(id);
    try {
      const res = await fetch(`/api/findings/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "RESOLVED" }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(data?.error || "Could not mark finding resolved");
        return;
      }
      toast.success("Finding marked resolved");
      fetchRun();
      fetchFindings();
    } finally {
      setResolvingId(null);
    }
  }

  if (!runId) notFound();
  if (loading) {
    return (
      <LoadingSkeleton
        label="Loading domain"
        className="h-80 animate-pulse rounded-[12px] bg-muted"
      />
    );
  }
  if (!run) return null;

  const domainLabel = DOMAIN_META[domain]?.label ?? domain;
  const domainCompareHref = historyAvailableFor === historyUrl
    ? `/projects/${projectSlug}/runs/${params.runSlug}/domains/${encodeURIComponent(params.domain)}/compare`
    : undefined;
  const runDateShort = formatRunDate(run.createdAt);
  const breadcrumbProps = {
    projectName: run.project.name,
    projectSlug,
    runSlug: params.runSlug,
    runNumber: run.runNumber,
    runDate: runDateShort,
    current: domainLabel,
  };
  // Stands where the grade stands: a domain that was not audited has none.
  const notAuditedNotice = auditPhase.notAudited && (
    <NotAuditedNotice
      reason={notAuditedReason(auditPhase.notAudited, result?.failureReason ?? null)}
      className="mt-4"
    />
  );
  // The server re-audits a domain only inside a COMPLETED run.
  const reauditClosed =
    run.status === "COMPLETED"
      ? null
      : isTerminalStatus(run.status as AuditRunStatus)
        ? "This run is not complete, so its domains can't be re-audited. Start a new audit on the project page."
        : "This run is still in progress. You can re-audit a domain after it completes.";
  const reauditClosedNote = reauditClosed && (
    <p className="mt-3 text-[13px] text-muted-foreground">
      <span>{reauditClosed}</span>{" "}
      <Link
        href={`/projects/${projectSlug}`}
        className="font-medium text-foreground underline underline-offset-2 hover:no-underline"
      >
        Open the project
      </Link>
    </p>
  );
  const reauditButton = reauditClosed === null && (
    <Button onClick={reAuditDomain} disabled={reauditing || coolingDown}>
      {reauditing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Play className="mr-2 h-4 w-4" />}
      {coolingDown ? `Try again in ${secondsLeft}s` : "Re-audit domain"}
    </Button>
  );

  // The run ended without a result for this domain: there is nothing to list.
  if (auditPhase.phase === "not-audited") {
    return (
      <section className="rounded-[16px] border bg-card p-6">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0">
            <RunBreadcrumb {...breadcrumbProps} className="mb-2" />
            <h1 className="text-3xl font-semibold tracking-tight">{domainLabel}</h1>
          </div>
          <div className="flex flex-wrap gap-2">{reauditButton}</div>
        </div>
        {notAuditedNotice}
        {reauditClosedNote}
      </section>
    );
  }

  // A domain that is auditing / outside the run / failed renders a loading,
  // empty or error state — keep the breadcrumb chrome, hide the (possibly stale
  // or missing) grade + findings. The full results render runs only below.
  if (auditPhase.phase !== "results" || !result) {
    return (
      <div className="space-y-4">
        <section className="rounded-[16px] border bg-card p-6">
          <RunBreadcrumb {...breadcrumbProps} />
          <h1 className="mt-2 text-3xl font-semibold tracking-tight">{domainLabel}</h1>
          {notAuditedNotice}
          {auditPhase.phase !== "running" && reauditClosedNote}
        </section>
        <DomainAuditState
          phase={auditPhase.phase === "results" ? "empty" : auditPhase.phase}
          domainLabel={domainLabel}
          error={auditPhase.error}
          onRetry={reauditClosed === null ? reAuditDomain : undefined}
          retryDisabled={coolingDown || reauditing}
          progress={auditPhase.progress}
          // The old result stays live during a re-audit: its engine time is
          // the estimate for the Auditing step.
          lastDurationMs={result?.durationMs ?? null}
        />
      </div>
    );
  }
  // The filter chips and the severity mix count one set: the grade-bearing
  // findings at their reviewed severity. Those are the rows of the Active tier.
  const counts = gradeBearingCountsFromFindings(findings);
  const gradedCounts = liveDomain?.counts ?? counts;
  const activeTotal =
    counts.critical + counts.high + counts.medium + counts.low + counts.info;
  const openCount = gradedCount(gradedCounts) + infoCount(gradedCounts);
  const evaluated = auditPhase.notAudited === null;
  const unfiltered = filter === "all" && sourceFilter === "all";
  // Without a finding, a domain that was not audited has nothing to filter, and
  // an empty list there would read as a clean result.
  const showFindings = evaluated || findings.length > 0 || !unfiltered;
  const hasRowsOutsideActive = findings.length > activeTotal;
  const staticCount = findings.filter(
    (finding) => finding.source === "STATIC_ANALYZER"
  ).length;
  const filterCounts: Record<(typeof filters)[number], number> = {
    all: activeTotal,
    critical: counts.critical,
    high: counts.high,
    medium: counts.medium,
    low: counts.low,
    info: counts.info,
  };
  const filterLabels: Record<(typeof filters)[number], string> = {
    all: "All",
    critical: "Critical",
    high: "High",
    medium: "Medium",
    low: "Low",
    info: "Info",
  };

  const durationLabel = formatDuration(result.durationMs);
  // The result's own date: a single-domain re-audit replaces one result inside
  // an older run, so the run's date would sit beside the new result's numbers.
  const resultDate = formatRunDate(result.createdAt);
  const resultSavedMs = Date.parse(result.createdAt);
  const resultSavedAt = Number.isNaN(resultSavedMs) ? null : resultSavedMs;
  const reaudited = historyUrl !== null && historyAvailableFor === historyUrl;
  const resultDateLabel = reaudited ? `re-audited ${resultDate}` : resultDate;
  const reauditLabels = findingLabels?.url === labelsUrl ? findingLabels.labels : null;

  return (
    <div className="space-y-4">
      <section className="rounded-[16px] border bg-card p-6">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-4">
            {evaluated && <GradePill grade={liveDomain?.grade} size="lg" />}
            <div className="min-w-0">
              <RunBreadcrumb {...breadcrumbProps} className="mb-2" />
              <h1 className="text-3xl font-semibold tracking-tight">{domainLabel}</h1>
              <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                <span className="text-foreground">
                  {findingsLoadFailed ? "--" : findings.length}
                </span>{" "}
                findings
                {evaluated && (
                  <>
                    <span className="mx-1.5 opacity-40">·</span>
                    score <span className="text-foreground">{liveDomain?.score ?? "--"}/100</span>
                  </>
                )}
                <span className="mx-1.5 opacity-40">·</span>
                {resultDateLabel}
                {durationLabel && (
                  <>
                    <span className="mx-1.5 opacity-40">·</span>
                    {durationLabel}
                  </>
                )}
              </p>
              <HiddenCounter
                count={result.hiddenCount ?? 0}
                level="domain"
                variant="in-app"
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {run.status === "COMPLETED" && (
              <DownloadFindingsButton
                runId={run.id}
                domain={domain}
                size="default"
                notAudited={!evaluated}
              />
            )}
            <CompareAuditsButton
              projectSlug={projectSlug}
              completedRunCount={run.project._count.auditRuns}
              domainCompareHref={domainCompareHref}
              variant="outline"
            />
            {reauditButton}
          </div>
        </div>
        {notAuditedNotice}
        {reauditClosedNote}
      </section>

      {/* A failed re-audit leaves a result on screen: keep it and say why the
          re-audit did not finish and where the findings come from. */}
      {auditPhase.reauditFailure && (
        <ReauditFailedBanner
          domainLabel={domainLabel}
          error={auditPhase.reauditFailure.error}
          startedAt={auditPhase.reauditFailure.startedAt}
          resultSavedAt={resultSavedAt}
          onRetry={reAuditDomain}
          onDismiss={() => void auditPhase.dismissFailure()}
          retryDisabled={coolingDown || reauditing}
        />
      )}

      {/* Zeros on a domain that was not audited would read as a clean result. */}
      {(evaluated || openCount > 0) && (
        <Section
          title="Severity mix · this domain"
          hint={`${findingsLoadFailed ? "--" : activeTotal} open · ${resultDate}`}
        >
          <SeverityBreakdown counts={gradedCounts} />
        </Section>
      )}

      {/* A domain that was not audited can keep the summary of an earlier audit. */}
      <AuditorSummary summary={evaluated ? result.summary : null} />

      {findingsLoadFailed ? (
        <FormAlert id="findings-load-error" className="flex flex-wrap items-center justify-between gap-3">
          <span>Couldn&apos;t load the findings. Nothing was deleted: the request failed.</span>
          <Button variant="outline" size="sm" onClick={() => void fetchFindings()}>
            Try again
          </Button>
        </FormAlert>
      ) : showFindings ? (
        <>
        <div className="flex flex-wrap items-center gap-2 px-1">
          <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
            Filter
          </span>
          {filters.map((item) => {
            const active = filter === item;
            return (
              <button
                key={item}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(item)}
                className={cn(
                  "rounded-[6px] px-2.5 py-1 font-mono text-[11.5px] font-medium transition-colors",
                  active
                    ? "bg-amber-500 text-ink-1000"
                    : "bg-muted text-foreground/70 hover:bg-muted/70"
                )}
              >
                {filterLabels[item]}{" "}
                {/* The chip's own text colour: it passes 4.5:1 on both chip
                    backgrounds. Opacity on the count did not. */}
                <span className="font-normal">({filterCounts[item]})</span>
              </button>
            );
          })}
          {staticCount > 0 && (
            <div className="ml-2 flex items-center gap-1 border-l pl-2">
              <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
                Source
              </span>
              {sourceFilters.map((item) => {
                const active = sourceFilter === item;
                const label =
                  item === "all" ? "All" : item === "llm" ? "LLM" : "Static";
                return (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSourceFilter(item)}
                    className={cn(
                      "rounded-[6px] px-2 py-1 font-mono text-[11px] font-medium transition-colors",
                      active
                        ? "bg-amber-500 text-ink-1000"
                        : "bg-muted text-foreground/70 hover:bg-muted/70"
                    )}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
          <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">
            click any row to inspect →
          </span>
          {hasRowsOutsideActive && <ChipCountsNote className="basis-full" />}
        </div>

        <section className="space-y-3">
          {visibleFindings.length === 0 ? (
            // The server's count, not the list: the list is also empty while it
            // loads.
            evaluated && unfiltered && liveDomain && openCount === 0 ? (
              <EmptyActiveNotice />
            ) : (
              <div role="status" className="py-10 text-center text-sm text-muted-foreground">
                No findings match this filter.
              </div>
            )
          ) : (
            <>
              {evaluated && visibleTiers.active.length === 0 && <EmptyActiveNotice />}
              {visibleTierSections.map((section) =>
                section.findings.length > 0 ? (
                  <div key={section.key} className="space-y-3">
                    <div className="font-mono text-[10px] font-semibold uppercase text-muted-foreground">
                      {section.label}
                    </div>
                    {section.findings.map((finding) => (
                      <div key={finding.id} id={`finding-${finding.id}`}>
                        {finding.source === "STATIC_ANALYZER" && (
                          <div className="mb-2 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                            <span className="rounded-md border px-2 py-1">Static analyzer</span>
                            {finding.analyzerRun && (
                              <span>
                                {finding.analyzerRun.analyzerId}@{finding.analyzerRun.analyzerVersion}
                              </span>
                            )}
                          </div>
                        )}
                        <FindingRow
                          finding={toFindingRow(finding, evaluated, reauditLabels?.[finding.id])}
                          expanded={openId === finding.id}
                          onToggle={() => setOpenId(openId === finding.id ? null : finding.id)}
                          onMarkResolved={markFindingResolved}
                          onRecheck={recheckFinding}
                          onAcceptRisk={setAcceptRiskFindingId}
                          rechecking={recheckingId === finding.id}
                          sourceLink={buildSourceLink(run.project, run.branch ?? null, finding)}
                        />
                        {resolvingId === finding.id && (
                          <div
                            role="status"
                            className="mt-2 font-mono text-xs text-muted-foreground"
                          >
                            Marking finding resolved…
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : null
              )}
            </>
          )}
        </section>
        </>
      ) : null}
      {projectId && (
        <MarkAsAcceptedRiskModal
          projectId={projectId}
          findingId={acceptRiskFindingId ?? ""}
          open={acceptRiskFindingId !== null}
          onOpenChange={(open) => {
            if (!open) setAcceptRiskFindingId(null);
          }}
          onSuccess={() => {
            setAcceptRiskFindingId(null);
            fetchRun();
            fetchFindings();
          }}
        />
      )}
    </div>
  );
}

function formatDuration(ms: number | null): string | null {
  if (ms === null || ms <= 0) return null;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${hours}h ${String(mins).padStart(2, "0")}m`;
}

function formatRunDate(iso: string): string {
  const d = new Date(iso);
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function toReauditLabel(label: DomainFindingLabel | undefined): FindingReauditLabel | null {
  if (!label) return null;
  if (label.kind === "NEW") return { kind: "new" };
  return { kind: "still-there", since: formatRunDate(label.since), orEarlier: label.orEarlier };
}

function toFindingRow(
  finding: Finding,
  domainEvaluated: boolean,
  label?: DomainFindingLabel
): FindingRowData {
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
    codeSnippet: finding.codeSnippet,
    suggestion: finding.suggestion,
    lineageStatus: finding.lineageStatus,
    firstSeenAt: finding.firstSeenAt,
    occurrenceCount: finding.occurrenceCount,
    markMovedFrom: finding.markMovedFrom,
    reauditLabel: toReauditLabel(label),
    effort: "Medium",
    // A domain without a score has no points to win back.
    scoreImpact: domainEvaluated ? scoreImpact : null,
    history: [{ run: "Current run", status: finding.status }],
    recheckEvidence: finding.recheck?.evidence ?? null,
    recheckNote: finding.recheck?.note ?? false,
    recheckFailed: finding.recheck?.failed ?? false,
    recheckReasoning: finding.recheck?.reasoning || null,
  };
}
