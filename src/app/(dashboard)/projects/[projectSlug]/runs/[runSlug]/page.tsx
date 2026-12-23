"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import { notFound, useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { githubAccessErrorMessage } from "@/lib/github/access-error-copy";
import { FormAlert } from "@/components/ui/form-alert";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { DownloadFindingsButton } from "@/components/redesign/projects/download-findings-button";
import { CompareAuditsButton } from "@/components/redesign/primitives/compare-audits-button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CostSummary, type CostSummaryData } from "@/components/audit/cost-summary";
import {
  CostBreakdownAdmin,
  type CostBreakdownAdminData,
} from "@/components/audit/cost-breakdown-admin";
import { RunProgress } from "@/components/audit/run-progress";
import { RunPhaseProgress } from "@/components/audit/run-phase-progress";
import { CancelRunButton } from "@/components/audit/cancel-run-button";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { isTerminalStatus, RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";
import { RunProgressBar } from "@/components/audit/run-progress-bar";
import {
  DomainProgressRail,
  buildAuditProgressRows,
  buildPromptProgressRows,
  type PromptProgress,
} from "@/components/audit/domain-progress-rail";
import type { AuditRunFailedPhase, AuditRunStatus } from "@/generated/prisma";
import { SpinningDomainIndicator } from "@/components/audit/spinning-domain-indicator";
import { LiveStreamLog, type LiveStreamFinding } from "@/components/audit/live-stream-log";
import { DomainGrade } from "@/components/audit/domain-grade";
import { BulkFindingActions } from "@/components/audit/bulk-finding-actions";
import { FindingList } from "@/components/findings/finding-list";
import { ComparativeReportSections } from "@/components/audit/comparative-report-sections";
import { RunSwitcher } from "@/components/audit/run-switcher";
// Lazy-load the heavy report libs (~150KB: react-markdown +
// react-syntax-highlighter) so they stay out of the report page's initial JS
// chunk and load only when the report actually renders. ssr:false is safe
// here — this is an auth-gated client page, not an SEO surface.
const MarkdownReport = dynamic(
  () => import("@/components/reports/markdown-report").then((m) => m.MarkdownReport),
  {
    ssr: false,
    loading: () => (
      <div className="py-8 text-center text-sm text-muted-foreground">Loading report…</div>
    ),
  }
);
import { DOMAIN_META } from "@/lib/domain-labels";
import type { CleanupEffort } from "@/lib/findings/grade";
import {
  coverageMessage,
  notAuditedReason,
  type RunCoverage,
} from "@/lib/audit/coverage-message";
import { formatAuditEngineLabel } from "@/lib/audit/engine-labels";
import { OFF_MAIN_NOTE, runSourceLabel } from "@/lib/audit/run-source-label";
import { formatCost, formatTokens } from "@/lib/usage/format";
import { WATCHDOG_MAX_RETRIES } from "@/lib/watchdog-constants";
import { useSidebar } from "@/components/redesign";
import { useNow } from "@/hooks/use-now";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import { HiddenCounter } from "@/components/redesign/primitives/hidden-counter";
import { SecretsRedactedBadge } from "@/components/redesign/primitives/secrets-redacted-badge";
import { buildGradeHeadlineAction } from "@/components/redesign/primitives/grade-headline";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";
import { Section } from "@/components/redesign/primitives/section";
import { SeverityBreakdown } from "@/components/redesign/primitives/severity-breakdown";
import { DomainsTable } from "@/components/redesign/projects/domains-table";
import { compareDomainsWorstFirst } from "@/lib/redesign/severity";
import { isGradeImproved, type LiveGrade } from "@/lib/findings/live-grade";

interface AuditResult {
  id: string;
  domainFailed: boolean;
  // The public failure text of a failed domain; null when the run stored none.
  failureReason?: string | null;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  score: number | null;
  markdownRaw: string;
  tokensUsed: number | null;
  durationMs: number | null;
  auditPrompt: { domain: string; name: string };
  _count: { findings: number };
  severityCounts: {
    CRITICAL: number;
    HIGH: number;
    MEDIUM: number;
    LOW: number;
    INFO: number;
  };
  sourceCounts: {
    LLM: number;
    STATIC_ANALYZER: number;
  };
  hiddenCount?: number;
}

interface StaticAnalyzerRun {
  id: string;
  analyzerId: string;
  analyzerVersion: string;
  status: string;
  durationMs: number | null;
  findingsCreated: number;
  errorMessage: string | null;
}

interface RunDetail {
  id: string;
  // The run's number inside its project (#1 is the first run).
  runNumber?: number | null;
  status: string;
  failedPhase: string | null;
  retryCount: number;
  engine: string | null;
  engineModel?: string | null;
  branch?: string | null;
  headSha?: string | null;
  // The run audited another branch than the main one.
  offMain?: boolean;
  isSuperAdmin?: boolean;
  secretsRedactedCount?: number;
  // How many domains this run audits: the denominator of the progress and the
  // ETA. 0 while the run has no plan and no active prompt.
  expectedDomainCount: number;
  // Which domains of the run have a valid result.
  coverage?: RunCoverage | null;
  // Active domains in audit order; names the per-domain progress rows.
  activeDomains?: string[];
  // Set only while the run is PREPARING_PROMPTS.
  promptProgress?: PromptProgress | null;
  // Set only while the run is RUNNING: the domains in run order, and the ones
  // the runner audits now (they have no result row until they finish).
  auditProgress?: { order: string[]; inFlightDomains: string[] } | null;
  phasePlan?: string[][] | null;
  // Live grade derived from the active set (read-time). `baselineGrade`
  // is the frozen audit verdict, surfaced only for the "↑ from D" hint. A
  // partial run has neither.
  liveGrade?: LiveGrade | null;
  baselineGrade?: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  currentPhase: number | null;
  refinementRun?: {
    status: string;
    findingsInput: number;
    findingsVisible: number;
    findingsHidden: number;
  } | null;
  project: { id: string; name: string; _count: { auditRuns: number } };
  results: AuditResult[];
  staticAnalyzerRuns: StaticAnalyzerRun[];
  costSummary: CostSummaryData;
  costBreakdown?: CostBreakdownAdminData;
  previousRunId: string | null;
  comparisonSummary: {
    resolvedCount: number;
    carriedCount: number;
    newCount: number;
  } | null;
}

function RunStatusBadge({
  status,
  retryCount,
}: {
  status: string;
  retryCount: number;
}) {
  if (status === "COMPLETED") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-grade-a/30 bg-grade-a/10 px-2.5 py-[3px] font-mono text-[10.5px] font-medium text-grade-a">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-grade-a" />
        Completed
      </span>
    );
  }

  if (status === "RUNNING" && retryCount > 0) {
    return (
      <Badge
        variant="outline"
        className="border-orange-500/30 bg-orange-500/10 font-mono text-[10px] text-orange-600 dark:text-orange-400"
      >
        Retry {retryCount}/{WATCHDOG_MAX_RETRIES}
      </Badge>
    );
  }

  if (status === "FAILED") {
    return (
      <Badge variant="destructive" className="font-mono text-[10px]">
        Failed
      </Badge>
    );
  }

  return (
    <Badge variant="outline" className="font-mono text-[10px]">
      {status === "RUNNING" ? "Running" : status}
    </Badge>
  );
}

const LAUNCH_FALLBACK_ERROR = "Couldn't start the audit. Try again.";
type LaunchTarget = { id: string; slug: string; existing?: boolean };

function isLaunchTarget(body: unknown): body is LaunchTarget {
  return typeof body === "object" && body !== null &&
    "id" in body && typeof body.id === "string" && body.id.length > 0 &&
    "slug" in body && typeof body.slug === "string" && /^[a-zA-Z0-9_-]+$/.test(body.slug);
}

function launchErrorMessage(body: unknown, githubAppEnabled: boolean) {
  if (!body || typeof body !== "object") return LAUNCH_FALLBACK_ERROR;
  const error = "error" in body && typeof body.error === "string" ? body.error.trim() : "";
  const code = "code" in body && typeof body.code === "string" ? body.code : error;
  return githubAccessErrorMessage(code, { githubAppEnabled }) ?? (error || LAUNCH_FALLBACK_ERROR);
}

interface AuditTelemetry {
  turnCount: number;
  cacheHitRate: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalCostUsd: string;
  byTool: Record<string, { count: number; errors: number; avgLatencyMs: number }>;
  staticAnalyzerSummary?: {
    totalRuns: number;
    completed: number;
    failed: number;
    skipped: number;
    findingsCreated: number;
  };
  staticAnalyzers?: StaticAnalyzerRun[];
  domains: Array<{
    domain: string;
    turnCount: number;
    cacheHitRate: number;
    costUsd: string;
    toolCalls: Array<{
      toolName?: string;
      latencyMs?: number;
      success?: boolean;
      errorMessage?: string;
    }>;
  }>;
}

interface Finding {
  id: string;
  severity: string;
  status: string;
  title: string;
  description: string;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  category: string;
  findingRef: string | null;
  source: "LLM" | "STATIC_ANALYZER";
  createdAt?: string | null;
  firstSeenAt?: string | null;
  occurrenceCount?: number | null;
  lineageStatus?: string | null;
  auditResult?: { auditPrompt: { domain: string; name: string } };
  acceptedRisk: { arId: string; title: string } | null;
  analyzerRun: {
    analyzerId: string;
    analyzerVersion: string;
    status: string;
    durationMs: number | null;
  } | null;
}

export default function RunDetailPage() {
  const router = useRouter();
  const params = useParams<{ runSlug: string }>();
  const { projectSlug, resolveRunId, githubAppEnabled } = useProjectRoute();
  const runId = resolveRunId(params.runSlug);
  const { setContext } = useSidebar();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedDomain, setSelectedDomain] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<AuditTelemetry | null>(null);
  const [starting, setStarting] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [existingRun, setExistingRun] = useState<LaunchTarget | null>(null);
  // The last findings request failed. The list or the live stream says so.
  const [findingsError, setFindingsError] = useState(false);
  // Numbers the findings requests. `fetchFindings` uses them to drop a stale reply.
  const findingsRequestRef = useRef(0);
  // The number of the newest reply on screen, and the domain of the newest request.
  const findingsAppliedRef = useRef(0);
  const findingsDomainRef = useRef<string | null>(null);
  const initialDomainSet = useRef(false);
  // Track poll-error edge so we surface a single toast on the transition
  // into a failing state (and a recovery toast when it heals) instead of
  // spamming one per 5s tick while the run keeps polling.
  const pollErroredRef = useRef(false);

  // The elapsed minutes of a live run read the clock from here: a render must
  // not call `Date.now()`.
  const now = useNow(30_000);

  // The two loaders write state only in promise callbacks, not after an
  // `await`: effects call them, and the react-hooks lint counts a setState
  // after an `await` as synchronous.
  //
  // Fetch WITHOUT `?includeRaw=1` on purpose. In non-raw mode
  // GET /api/runs/[id] remaps `grade → gradeRefined ?? grade`, so every
  // `r.grade` read below (counts and progress) sees the canonical verdict. Adding includeRaw
  // would return the raw `grade` (null for new-format domains) and silently
  // break those counts — do not change this fetch to request raw.
  const fetchRun = useCallback(
    () =>
      fetch(`/api/runs/${runId}`)
        .then(async (res) => {
          if (!res.ok) {
            // Surface stale state instead of silently swallowing the failure. Toast
            // only on the transition into error so the 5s poll loop can't spam.
            if (!pollErroredRef.current) {
              pollErroredRef.current = true;
              toast.error("Couldn't refresh run status — showing last known state.");
            }
            return;
          }
          const data = await res.json();
          if (pollErroredRef.current) {
            pollErroredRef.current = false;
            toast.success("Run status reconnected.");
          }
          setRun(data);
          // A failed domain has no findings tab, so wait for a domain that has one.
          const initial = data.results.find(
            (result: { domainFailed?: boolean }) => !result.domainFailed
          );
          if (!initialDomainSet.current && initial) {
            setSelectedDomain(initial.auditPrompt.domain);
            initialDomainSet.current = true;
          }
        })
        .catch(() => {
          // Network/parse failure — same single-toast-on-transition policy.
          if (!pollErroredRef.current) {
            pollErroredRef.current = true;
            toast.error("Couldn't refresh run status — showing last known state.");
          }
        })
        .finally(() => setLoading(false)),
    [runId]
  );

  const fetchFindings = useCallback(() => {
    // A reply sets the findings or the error only if it is for the domain on
    // screen and newer than the reply already shown. A reply for a domain the
    // user left can answer last, so it is dropped. A reply that a newer request
    // overlapped still lands: a live run asks again on every 5 s poll, and a
    // reply slower than that must not be dropped every time.
    const request = ++findingsRequestRef.current;
    findingsDomainRef.current = selectedDomain;
    const isCurrent = () =>
      findingsDomainRef.current === selectedDomain && request > findingsAppliedRef.current;
    const apply = (update: () => void) => {
      if (!isCurrent()) return;
      findingsAppliedRef.current = request;
      update();
    };
    const url = new URL(`/api/runs/${runId}/findings`, window.location.origin);
    if (selectedDomain) url.searchParams.set("domain", selectedDomain);
    url.searchParams.set("limit", "100");
    return fetch(url.toString())
      .then(async (res) => {
        if (!res.ok) {
          apply(() => setFindingsError(true));
          return;
        }
        const json = await res.json();
        apply(() => {
          setFindings(json.data);
          setFindingsError(false);
        });
      })
      .catch(() => {
        // Network or parse failure: the page shows the error state with a Retry.
        apply(() => setFindingsError(true));
      });
  }, [runId, selectedDomain]);

  useEffect(() => {
    fetchRun();
  }, [fetchRun]);

  useEffect(() => {
    setContext({ kind: null });
    return () => setContext({ kind: null });
  }, [setContext]);

  useEffect(() => {
    if (run && selectedDomain) {
      fetchFindings();
    }
  }, [run, selectedDomain, fetchFindings]);

  useEffect(() => {
    if (!run?.isSuperAdmin || run.engine !== "claude_sdk") return;
    fetch(`/api/admin/audit-runs/${run.id}/telemetry`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setTelemetry(data))
      .catch(() => setTelemetry(null));
  }, [run?.id, run?.engine, run?.isSuperAdmin]);

  // Poll for status updates if not completed
  useEffect(() => {
    if (!run || run.status === "COMPLETED" || run.status === "FAILED") return;
    const interval = setInterval(fetchRun, 5000);
    return () => clearInterval(interval);
  }, [run, fetchRun]);

  const failedDomains = run?.results
    .filter((r) => r.domainFailed)
    .map((r) => r.auditPrompt.domain) ?? [];
  const isCapMidRunFailure = Boolean(
    run?.errorMessage && /cap exceeded/i.test(run.errorMessage)
  );

  function reportLaunchError(message: string) {
    setLaunchError(message);
    toast.error(message);
  }

  async function startNewRun() {
    if (!run || starting) return;
    setStarting(true);
    setLaunchError(null);
    setExistingRun(null);
    try {
      const res = await fetch(`/api/projects/${run.project.id}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(run.branch ? { branch: run.branch } : {}),
      });
      const body: unknown = await res.json();
      if (!res.ok) return reportLaunchError(launchErrorMessage(body, githubAppEnabled));
      if (!isLaunchTarget(body)) return reportLaunchError(LAUNCH_FALLBACK_ERROR);
      if (res.status === 200 && body.existing === true) {
        setExistingRun(body);
        return;
      }
      if (res.status !== 201 || body.existing) return reportLaunchError(LAUNCH_FALLBACK_ERROR);

      const href = `/projects/${projectSlug}/runs/${body.slug}`;
      // Next reuses the current layout on soft navigation. Load a fresh map
      // from the server when the destination was created after this layout.
      if (resolveRunId(body.slug) === body.id) router.push(href);
      else window.location.assign(href);
    } catch {
      reportLaunchError(LAUNCH_FALLBACK_ERROR);
    } finally {
      setStarting(false);
    }
  }

  if (!runId) {
    notFound();
  }

  if (loading) {
    return (
      <LoadingSkeleton
        label="Loading audit run"
        className="h-64 animate-pulse rounded-lg bg-muted"
      />
    );
  }

  if (!run) return null;

  const selectedResult = run.results.find(
    (r) => r.auditPrompt.domain === selectedDomain
  );
  const runActive = run.status !== "COMPLETED" && run.status !== "FAILED";
  const runEnded = isTerminalStatus(run.status as AuditRunStatus);
  const isLiveMode = ["RUNNING", "PARSING"].includes(run.status);
  // A completed run that left domains out has no overall grade: the coverage
  // stands in its place everywhere on the page.
  const partialCoverage =
    run.status === "COMPLETED" && run.coverage && !run.coverage.complete ? run.coverage : null;
  const completedResults = run.results.filter((r) => !r.domainFailed && r.grade);
  const completedCount = completedResults.length;
  const targetDomains = run.expectedDomainCount;
  // Without a denominator the progress is indeterminate: no percent and no ETA.
  // Clamp at the source. `completedCount` can exceed
  // `targetDomains` when the live active-prompt count diverges from the result
  // rows, which would otherwise render ">100%" in the text label (the progress
  // bar clamps internally, the text did not). All consumers are display-only.
  const overallPercent =
    targetDomains > 0 ? Math.min(100, (completedCount / targetDomains) * 100) : null;
  const startedAtMs = run.startedAt ? new Date(run.startedAt).getTime() : null;
  const elapsedMin = startedAtMs
    ? Math.max(0, Math.round((now - startedAtMs) / 60_000))
    : null;
  const finishedWithDuration = completedResults.filter(
    (r) => r.durationMs && r.durationMs > 0
  );
  const avgDomainMs =
    finishedWithDuration.length > 0
      ? finishedWithDuration.reduce((sum, r) => sum + (r.durationMs ?? 0), 0) /
        finishedWithDuration.length
      : null;
  const remainingMin = avgDomainMs
    ? Math.max(0, Math.round(((targetDomains - completedCount) * avgDomainMs) / 60_000))
    : null;
  const remainingLabel =
    overallPercent === null
      ? null
      : remainingMin === null
        ? "calculating…"
        : remainingMin >= 60
          ? `~${Math.floor(remainingMin / 60)}h ${remainingMin % 60}m remaining`
          : `~${remainingMin}m remaining`;
  // The card for the non-live active phases shows one row per domain. While the
  // prompts are generated, a row's check means "tailored and ready to audit",
  // not "audited": the subtitle and the note below the rows say so.
  const promptProgress =
    run.status === "PREPARING_PROMPTS" ? run.promptProgress ?? null : null;
  const auditProgress = run.status === "RUNNING" ? run.auditProgress ?? null : null;
  const plannedDomains = run.phasePlan?.flat() ?? [];
  const domainRows = promptProgress
    ? buildPromptProgressRows(run.activeDomains ?? [], promptProgress)
    : buildAuditProgressRows(
        // A run that ended lists the domains it planned, not today's active ones.
        runEnded
          ? plannedDomains
          : auditProgress?.order ??
              (plannedDomains.length > 0 ? plannedDomains : run.activeDomains ?? []),
        run.results,
        auditProgress?.inFlightDomains ?? [],
        runEnded
      );
  const resultByDomain = new Map(
    run.results.map((result) => [result.auditPrompt.domain, result])
  );
  // In run order the domain in progress sits below the finished ones, out of
  // view: the live panel scrolls, and the prompts rail runs below the fold. It
  // goes first in both; the rest keep run order.
  const activeFirstRows = [
    ...domainRows.filter((row) => row.state === "active"),
    ...domainRows.filter((row) => row.state !== "active"),
  ];
  const preparedDomainCount = domainRows.filter((row) => row.state === "done").length;
  const overallPercentLabel = overallPercent === null ? null : `${Math.round(overallPercent)}%`;
  const completeLabel =
    overallPercent === null
      ? `${domainCountLabel(completedCount)} complete`
      : `${completedCount}/${targetDomains} domains complete`;
  const overallProgressBar =
    overallPercent === null ? (
      <IndeterminateProgressBar label="Overall audit progress" />
    ) : (
      <RunProgressBar percent={overallPercent} label="Overall audit progress" />
    );
  const liveSubtitleParts = [
    elapsedMin !== null ? `Started ${elapsedMin}m ago` : null,
    completeLabel,
    remainingLabel,
  ].filter((part): part is string => Boolean(part));
  const liveStreamFindings: LiveStreamFinding[] = findings.slice(0, 20).map(
    (f) => ({
      id: f.id,
      severity: f.severity,
      source: f.source,
      title: f.title,
      filePath: f.filePath,
      lineNumber: f.lineNumber,
      createdAt: f.createdAt ?? null,
      domain: f.auditResult?.auditPrompt.domain ?? null,
    })
  );
  const overallSeverityCounts = run.results.reduce(
    (acc, result) => {
      acc.CRITICAL += result.severityCounts.CRITICAL;
      acc.HIGH += result.severityCounts.HIGH;
      acc.MEDIUM += result.severityCounts.MEDIUM;
      acc.LOW += result.severityCounts.LOW;
      acc.INFO += result.severityCounts.INFO;
      return acc;
    },
    { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 }
  );
  // Only surface the live grade once the run is COMPLETED.
  // Mid-run, `liveGrade` is derived from partial findings and would show a
  // premature letter, so the grade stays unknown until done. There is no
  // fallback to a stored grade: it can come from a run that left domains out.
  const headlineLiveOverall =
    run.status === "COMPLETED" ? run.liveGrade?.overall : undefined;
  // Until the project has a completed audit, its page redirects to the
  // in-flight run, so ← there would land right back here.
  const projectPageRedirectsHere =
    run.project._count.auditRuns === 0 &&
    (RUN_SLOT_STATUSES as readonly string[]).includes(run.status);
  const heroCounts = headlineLiveOverall?.counts ?? overallSeverityCounts;
  const heroGrade = headlineLiveOverall?.grade ?? null;
  const heroEffort = headlineLiveOverall?.cleanupEffort ?? null;
  const runStatusMessage = partialCoverage
    ? coverageMessage(partialCoverage)
    : run.status === "COMPLETED"
      ? `Audit complete.${heroGrade ? ` Grade ${heroGrade}.` : ""}`
      : !runActive || run.status === "CANCELED"
        ? null
        : promptProgress
          ? `${preparedDomainCount} of ${domainRows.length} domains tailored to your stack`
          : overallPercentLabel === null
            ? completeLabel
            : `${completedCount} of ${targetDomains} domains complete, ${overallPercentLabel}`;
  // The links to these domains sit right under this sentence.
  const headlineAction = partialCoverage
    ? `Re-audit the ${
        partialCoverage.notEvaluated.length === 1 ? "domain" : "domains"
      } below to finish checking this project.`
    : buildGradeHeadlineAction(
        heroCounts,
        run.status as AuditRunStatus,
        run.coverage?.complete === true
      );
  const runTitle = run.runNumber != null ? `Run #${run.runNumber}` : "Audit run";
  const runDateLabel = new Date(run.createdAt).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const engineLabel = run.engine ? formatAuditEngineLabel(run.engine, run.engineModel) : null;
  const sourceLabel = runSourceLabel(run);
  const domainHref = (domain: string) =>
    `/projects/${projectSlug}/runs/${params.runSlug}/domains/${domain.toLowerCase()}`;
  // A row's grade, effort and severity counts all come from the live
  // (active) set, so the row agrees with the domain page it opens.
  const auditedRows = run.results
    .filter((r) => !r.domainFailed)
    .map((r) => {
      const live = run.liveGrade?.domains[r.id];
      const counts = live?.counts ?? r.severityCounts;
      return {
        domain: r.auditPrompt.domain,
        label: domainLabel(r),
        grade: live?.grade ?? null,
        cleanupEffort: live?.cleanupEffort ?? null,
        severityCounts: counts,
        score: live?.score ?? null,
        findingCount: counts.CRITICAL + counts.HIGH + counts.MEDIUM + counts.LOW + counts.INFO,
      };
    })
    .sort(compareDomainsWorstFirst);
  const failedRows = run.results
    .filter((r) => r.domainFailed)
    .map((r) => ({
      domain: r.auditPrompt.domain,
      label: domainLabel(r),
      grade: null,
      severityCounts: run.liveGrade?.domains[r.id]?.counts ?? r.severityCounts,
      notAudited: notAuditedReason("FAILED", r.failureReason ?? null),
    }));
  // While the run is active, a domain without a result still waits for its audit.
  const missingDomains = new Set<string>(
    runEnded
      ? (run.coverage?.notEvaluated ?? [])
          .filter(({ outcome }) => outcome === "MISSING")
          .map(({ domain }) => domain)
      : []
  );
  const missingRows = [...missingDomains].map((domain) => ({
    domain,
    label: DOMAIN_META[domain]?.label ?? domain,
    grade: null,
    severityCounts: {},
    notAudited: notAuditedReason("MISSING", null),
  }));
  const domainTableRows = [...failedRows, ...missingRows, ...auditedRows];
  const domainOrderLabel =
    domainTableRows.length > auditedRows.length ? "not audited first" : "worst first";
  const backHref = projectPageRedirectsHere ? "/projects" : `/projects/${projectSlug}`;

  return (
    <div className="space-y-4">
      {/* One polite live region for the whole run: it stays mounted from the first
          phase to the end, because a region that mounts together with its text is
          not announced reliably. It holds counts and the outcome only, never the
          elapsed time. A failed run speaks through its alert. */}
      <p role="status" data-run-status="" className="sr-only">
        {runStatusMessage}
      </p>
      <section className="rounded-[16px] border bg-card p-6">
        <div className="flex flex-col gap-5 md:flex-row md:items-start md:justify-between">
          <div className="flex min-w-0 items-start gap-5">
            {!partialCoverage && <GradePill grade={heroGrade} size="xl" />}
            <div className="min-w-0">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <Button variant="ghost" size="icon" className="h-[26px] w-[26px]" asChild>
                  <Link
                    href={backHref}
                    aria-label={projectPageRedirectsHere ? "Back to projects" : "Back to project"}
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </Link>
                </Button>
                {projectPageRedirectsHere ? (
                  <BreadcrumbCrumb>{run.project.name}</BreadcrumbCrumb>
                ) : (
                  <Link href={`/projects/${projectSlug}`} className="rounded-[6px] hover:opacity-80">
                    <BreadcrumbCrumb>{run.project.name}</BreadcrumbCrumb>
                  </Link>
                )}
                <RunStatusBadge status={run.status} retryCount={run.retryCount} />
              </div>
              <h1 className="text-3xl font-semibold tracking-tight-2">{runTitle}</h1>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <p className="text-[15px] font-medium text-foreground">{headlineAction}</p>
                {!partialCoverage && (
                  <>
                    <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                      Cleanup
                    </span>
                    <EffortBadge effort={heroEffort} size="sm" />
                  </>
                )}
              </div>
              <CoverageNotice coverage={partialCoverage} hrefFor={domainHref} className="mt-3" />
              {run.status === "COMPLETED" &&
                isGradeImproved(run.liveGrade?.overall.grade, run.baselineGrade) && (
                  <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                    ↑ from {run.baselineGrade} at audit time
                  </p>
                )}
              <p className="mt-2 font-mono text-[11px] text-muted-foreground">
                {runDateLabel}
                {engineLabel ? ` · ${engineLabel}` : ""}
                {sourceLabel ? ` · ${sourceLabel}` : ""}
                {targetDomains > 0 ? ` · ${domainCountLabel(targetDomains)}` : ""}
              </p>
              {run.offMain && (
                <p className="mt-1 text-xs text-muted-foreground">{OFF_MAIN_NOTE}</p>
              )}
              {run.secretsRedactedCount ? (
                <div className="mt-2">
                  <SecretsRedactedBadge count={run.secretsRedactedCount} />
                </div>
              ) : null}
              <HiddenCounter
                count={run.refinementRun?.findingsHidden ?? 0}
                level="run"
                variant="in-app"
              />
            </div>
          </div>
          <div className="flex flex-col gap-2 md:items-end">
            <nav aria-label="Run" className="flex flex-wrap items-center gap-1 md:justify-end">
              <CompareAuditsButton
                projectSlug={projectSlug}
                completedRunCount={run.project._count.auditRuns}
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
              />
              <RunSwitcher projectId={run.project.id} currentRunId={run.id} />
            </nav>
            {run.status === "COMPLETED" && run.results.length > 0 && (
              <DownloadFindingsButton
                runId={run.id}
                runNumber={run.runNumber}
                partialArchive={partialCoverage !== null}
                className="self-start md:self-end"
              />
            )}
            {run.status !== "COMPLETED" && (
              <div className="flex flex-wrap items-center gap-2 md:justify-end">
                {/* The live panel below has its own per-domain rows. */}
                {!isLiveMode && (
                  <RunProgress
                    status={run.status}
                    currentPhase={run.currentPhase}
                    completedDomains={completedResults.map((r) => r.auditPrompt.domain)}
                    failedDomains={failedDomains}
                    phases={run.phasePlan}
                  />
                )}
                {!isTerminalStatus(run.status as AuditRunStatus) && (
                  <CancelRunButton runId={run.id} />
                )}
              </div>
            )}
          </div>
        </div>
        {run.status === "COMPLETED" && run.previousRunId && run.comparisonSummary && (
          <ComparativeReportSections
            comparisonSummary={run.comparisonSummary}
            className="mt-5"
          />
        )}
      </section>

      {run.status !== "COMPLETED" && (
        <RunPhaseProgress
          status={run.status as AuditRunStatus}
          failedPhase={(run.failedPhase as AuditRunFailedPhase | null) ?? null}
          errorMessage={run.status === "FAILED" ? null : run.errorMessage}
          domainCount={targetDomains}
        />
      )}

      {run.status === "FAILED" && (
        <>
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-lg border border-destructive/50 bg-destructive/10 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm text-red-700 dark:text-destructive">
                {run.errorMessage ?? "This audit failed."}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={startNewRun}
                disabled={starting}
                aria-describedby={launchError ? "launch-error" : undefined}
              >
                <RotateCcw className="mr-2 h-3.5 w-3.5" />
                {starting ? "Starting…" : "Start a new run"}
              </Button>
            </div>
            {isCapMidRunFailure && (
              <p className="text-xs text-red-700 dark:text-destructive">
                Check the project cap before starting a new run.{" "}
                <Link href={`/projects/${projectSlug}/settings`} className="underline hover:no-underline">
                  Adjust cap →
                </Link>
              </p>
            )}
          </div>
          <FormAlert id="launch-error">{launchError}</FormAlert>
          {existingRun && (
            <p role="status" className="text-sm">
              This project already has an active audit.{" "}
              {resolveRunId(existingRun.slug) === existingRun.id ? (
                <Link href={`/projects/${projectSlug}/runs/${existingRun.slug}`} className="underline">
                  View run
                </Link>
              ) : (
                <a href={`/projects/${projectSlug}/runs/${existingRun.slug}`} className="underline">
                  View run
                </a>
              )}
            </p>
          )}
        </>
      )}

      {isLiveMode && (
        <div className="space-y-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-semibold tracking-tight-2">
                Audit running
              </h2>
              <RunStatusBadge status={run.status} retryCount={run.retryCount} />
            </div>
            <p className="mt-1 font-mono text-[11.5px] text-muted-foreground">
              {liveSubtitleParts.join(" · ")}
            </p>
          </div>
          <div className="grid overflow-hidden rounded-[12px] border border-border bg-card lg:grid-cols-[320px_1fr]">
            <div className="border-b border-border p-4 lg:border-b-0 lg:border-r">
              <div className="mb-3 space-y-2">
                <div className="flex justify-between font-mono text-[11px] text-muted-foreground">
                  <span>Overall</span>
                  {/* The page-level status region speaks this count. */}
                  <span aria-hidden="true" className="text-amber-600 dark:text-amber-400">
                    {overallPercentLabel === null
                      ? completeLabel
                      : `${completedCount}/${targetDomains} · ${overallPercentLabel}`}
                  </span>
                </div>
                {overallProgressBar}
              </div>
              <div className="mb-3 mt-4 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                Domains
              </div>
              {activeFirstRows.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  The list of domains is not ready yet.
                </p>
              )}
              <div className="space-y-1.5">
                {activeFirstRows.map((row) => {
                  const domain = row.domain;
                  const result = resultByDomain.get(domain);
                  const isActive = row.state === "active";
                  const isDone = row.state === "done";
                  const isFailed = row.state === "failed";
                  const isSelected = domain === selectedDomain;
                  return (
                    <button
                      key={domain}
                      type="button"
                      data-domain={domain}
                      data-state={row.state}
                      aria-pressed={isSelected}
                      onClick={() => setSelectedDomain(domain)}
                      // The bar marks the selection on every row: an active row
                      // keeps its own border and fill.
                      className={`flex w-full flex-col gap-1.5 rounded-lg border p-2.5 text-left transition ${
                        isActive
                          ? "border-amber-500/30 bg-amber-50 dark:bg-amber-500/10"
                          : isSelected
                            ? "border-border bg-muted/40"
                            : "border-transparent hover:bg-muted/40"
                      } ${isSelected ? "shadow-[inset_3px_0_0_var(--foreground)]" : ""}`}
                    >
                      <div className="flex items-center gap-2.5">
                        {isActive ? (
                          <SpinningDomainIndicator />
                        ) : isDone ? (
                          <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-grade-a text-[8px] font-bold text-white">
                            ✓
                          </span>
                        ) : isFailed ? (
                          <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-grade-f text-ink-1000">
                            <AlertTriangle aria-hidden="true" className="h-2.5 w-2.5" />
                          </span>
                        ) : (
                          <span className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border border-dashed border-ink-300 dark:border-ink-600" />
                        )}
                        <span
                          className={`text-[13px] ${
                            isActive
                              ? "font-semibold"
                              : isDone
                                ? ""
                                : isFailed
                                  ? "text-red-700 dark:text-red-300"
                                  : "text-muted-foreground"
                          }`}
                        >
                          {row.label}
                        </span>
                        {isDone && result && (
                          <span className="ml-auto">
                            <DomainGrade grade={result.grade} />
                          </span>
                        )}
                      </div>
                      {isActive && (
                        <p className="pl-6 font-mono text-[10.5px] text-amber-600 dark:text-amber-400">
                          analysing… {run.status.toLowerCase()}
                        </p>
                      )}
                      {isFailed && (
                        <p className="pl-6 font-mono text-[10.5px] text-red-700 dark:text-red-300">
                          failed
                        </p>
                      )}
                      {isDone && result && (
                        <div className="flex justify-between pl-6 font-mono text-[10px] text-muted-foreground">
                          <span>{result._count.findings} findings</span>
                          {result.durationMs ? (
                            <span>
                              {Math.round(result.durationMs / 60_000)}m{" "}
                              {Math.round((result.durationMs % 60_000) / 1000)}s
                            </span>
                          ) : null}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="min-h-80 bg-muted/20 p-4">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                  Live stream
                </h3>
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-amber-600 dark:text-amber-400">
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full bg-amber-400 [animation:va-live-dot_1.2s_ease-in-out_infinite]"
                  />
                  recording
                </span>
              </div>
              {findingsError ? (
                <FindingsLoadError onRetry={() => void fetchFindings()} />
              ) : (
                <LiveStreamLog findings={liveStreamFindings} />
              )}
            </div>
          </div>
        </div>
      )}

      {runActive && !isLiveMode && (
        <div className="rounded-xl border bg-card p-4">
          <div className="mb-3 flex items-baseline justify-between">
            <div>
              <h2 className="text-base font-semibold tracking-tight-2">
                Audit {run.status.toLowerCase()}
              </h2>
              <p className="text-xs text-muted-foreground">
                {promptProgress
                  ? `${preparedDomainCount}/${domainRows.length} domains tailored to your stack`
                  : completeLabel}
              </p>
            </div>
            <RunStatusBadge status={run.status} retryCount={run.retryCount} />
          </div>
          {domainRows.length > 0 ? (
            <DomainProgressRail rows={activeFirstRows} phase={promptProgress ? "prompts" : "audit"} />
          ) : (
            // An indeterminate bar reads as work in progress: not on a run that ended.
            (overallPercent !== null || !runEnded) && overallProgressBar
          )}
          {promptProgress && (
            <p className="mt-3 text-xs text-muted-foreground">
              A check means the domain is ready to audit. Grades come after the audit runs.
            </p>
          )}
        </div>
      )}

      {!isLiveMode && domainTableRows.length > 0 && (
        // Results first, run facts in a rail. Below lg the rail drops under the results.
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(340px,400px)]">
          <div className="min-w-0 space-y-4">
            <Section
              title="All findings"
              hint={runTitle}
              action={
                run.status === "COMPLETED" ? (
                  <BulkFindingActions
                    runId={run.id}
                    githubAppEnabled={githubAppEnabled}
                    onCompleted={async () => {
                      await Promise.all([fetchRun(), fetchFindings()]);
                    }}
                  />
                ) : undefined
              }
            >
              <SeverityBreakdown
                counts={heroCounts}
                footerHref={
                  run.status === "COMPLETED"
                    ? `/projects/${projectSlug}/runs/${params.runSlug}/findings`
                    : undefined
                }
                runLabel={run.status === "COMPLETED" ? runTitle : undefined}
              />
              {run.status === "COMPLETED" && (
                <p className="mt-3 text-[12.5px] text-muted-foreground">
                  {partialCoverage
                    ? "Counts the open and resolved findings. "
                    : "Counts the open and resolved findings, the ones that set the grade. "}
                  View all findings also lists the fixed, accepted-risk and false-positive ones.
                </p>
              )}
            </Section>

            <Section
              title="Domains"
              hint={`${domainTableRows.length} areas · ${domainOrderLabel} · ${
                run.status === "COMPLETED" ? "click to drill in" : "click to see findings"
              }`}
            >
              <DomainsTable
                rows={domainTableRows}
                showEffort
                selectedDomain={run.status === "COMPLETED" ? undefined : selectedDomain}
                // A completed run: each row links to the domain page. A live run:
                // each row selects the domain whose findings the tabs show. A
                // domain that was not audited links in both: its page says why and
                // lists the findings it kept. A tab would read as a clean result.
                hrefFor={(domain) =>
                  run.status === "COMPLETED" || missingDomains.has(domain) ||
                  resultByDomain.get(domain)?.domainFailed
                    ? domainHref(domain)
                    : undefined
                }
                onOpen={run.status === "COMPLETED" ? undefined : (domain) => setSelectedDomain(domain)}
              />
            </Section>

            {run.status !== "COMPLETED" && selectedResult && !selectedResult.domainFailed && (
              <Tabs defaultValue="findings">
                <TabsList>
                  <TabsTrigger value="findings">
                    Findings ({findings.length})
                  </TabsTrigger>
                  <TabsTrigger value="report">Full Report</TabsTrigger>
                </TabsList>
                <TabsContent value="findings" className="mt-4">
                  {findingsError ? (
                    <FindingsLoadError onRetry={() => void fetchFindings()} />
                  ) : (
                    <FindingList
                      projectId={run.project.id}
                      runId={run.id}
                      findings={findings}
                      onUpdate={fetchFindings}
                      githubAppEnabled={githubAppEnabled}
                    />
                  )}
                </TabsContent>
                <TabsContent value="report" className="mt-4">
                  <Section
                    title="Audit report"
                    hint={domainLabel(selectedResult)}
                    contentClassName="p-6"
                  >
                    <MarkdownReport content={selectedResult.markdownRaw} />
                  </Section>
                </TabsContent>
              </Tabs>
            )}
          </div>

          <aside aria-label="Run details" className="min-w-0 space-y-4 lg:sticky lg:top-0">
            <Section title="Run details" hint={engineLabel ?? undefined}>
              <CostSummary summary={run.costSummary} coverage={run.coverage} />
            </Section>
            {run.costBreakdown && (
              <Section title="Cost breakdown" hint="admin">
                <CostBreakdownAdmin breakdown={run.costBreakdown} />
              </Section>
            )}
            {(run.staticAnalyzerRuns ?? []).length > 0 && (
              <StaticAnalyzerSummary runs={run.staticAnalyzerRuns ?? []} />
            )}
            {telemetry && <AuditRunTelemetry telemetry={telemetry} />}
          </aside>
        </div>
      )}
    </div>
  );
}

function domainLabel(result: { auditPrompt: { domain: string } }): string {
  return DOMAIN_META[result.auditPrompt.domain]?.label ?? result.auditPrompt.domain;
}

function domainCountLabel(count: number): string {
  return `${count} ${count === 1 ? "domain" : "domains"}`;
}

// The run does not know yet how many domains it audits. No `aria-valuenow`: that
// is how a progress bar says it is indeterminate.
function IndeterminateProgressBar({ label }: { label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      className="h-[5px] w-full overflow-hidden rounded-[3px] bg-ink-200 dark:bg-ink-800"
    >
      <div className="h-full w-1/3 animate-pulse rounded-[3px] bg-amber-500 motion-reduce:animate-none" />
    </div>
  );
}

// The findings request failed. Pattern of the prompts page: an alert and a Retry.
function FindingsLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed p-6 text-center">
      <p role="alert" className="text-muted-foreground">
        Couldn&apos;t load findings.
      </p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

const ANALYZER_STATUS: Record<string, { label: string; dot: string }> = {
  // "completed", not "passed": an analyzer that ran to the end can still
  // report findings. The findings column says what it found.
  COMPLETED: { label: "completed", dot: "bg-grade-a" },
  FAILED: { label: "failed", dot: "bg-destructive" },
  SKIPPED: { label: "skipped", dot: "bg-ink-300 dark:bg-white/25" },
};

function analyzerStatus(status: string) {
  return (
    ANALYZER_STATUS[status] ?? {
      label: status.toLowerCase().replaceAll("_", " "),
      dot: "bg-amber-500",
    }
  );
}

function formatAnalyzerDuration(ms: number | null): string {
  if (ms === null) return "--";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function StaticAnalyzerSummary({ runs }: { runs: StaticAnalyzerRun[] }) {
  const findingsCreated = runs.reduce((sum, run) => sum + run.findingsCreated, 0);
  const completed = runs.filter((run) => run.status === "COMPLETED").length;

  return (
    <Section
      title="Static analysis"
      hint={`${completed} / ${runs.length} completed · ${findingsCreated} ${findingsCreated === 1 ? "finding" : "findings"}`}
    >
      <table className="w-full text-[13px]">
        <thead className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
          <tr>
            <th className="pb-2 text-left font-medium">Analyzer</th>
            <th className="pb-2 text-right font-medium">Findings</th>
            <th className="w-[64px] pb-2 text-right font-medium">Time</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const status = analyzerStatus(run.status);
            return (
              <tr key={run.id} className="border-t border-border/60">
                <td className="py-[9px] pr-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${status.dot}`} />
                    <span className="truncate font-mono text-[12px]">{run.analyzerId}</span>
                    <span className="sr-only">{status.label}</span>
                    {run.status !== "COMPLETED" && (
                      <span aria-hidden="true" className="font-mono text-[10.5px] text-muted-foreground">
                        {status.label}
                      </span>
                    )}
                  </span>
                  {/* The user needs the reason to act on it: visible text, not a title. */}
                  {run.errorMessage && (
                    <p className="mt-0.5 break-words pl-3.5 text-[11px] text-muted-foreground">
                      {run.errorMessage}
                    </p>
                  )}
                </td>
                <td className="py-[9px] text-right font-mono text-[12px] tabular-nums">
                  {run.findingsCreated}
                </td>
                <td className="py-[9px] text-right font-mono text-[12px] tabular-nums text-muted-foreground">
                  {formatAnalyzerDuration(run.durationMs)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Section>
  );
}

function AuditRunTelemetry({ telemetry }: { telemetry: AuditTelemetry }) {
  const toolStats = Object.entries(telemetry.byTool);

  return (
    <Section title="SDK telemetry" hint="super admin">
      <dl className="grid grid-cols-2 gap-3">
        <TelemetryStat label="Turns" value={String(telemetry.turnCount)} />
        <TelemetryStat
          label="Cache hit rate"
          value={`${Math.round(telemetry.cacheHitRate * 100)}%`}
        />
        <TelemetryStat
          label="Cache read"
          value={formatTokens(telemetry.cacheReadInputTokens)}
        />
        <TelemetryStat
          label="Recorded cost"
          value={formatCost(Number(telemetry.totalCostUsd))}
        />
      </dl>

      {toolStats.length > 0 && (
        <table className="mt-4 w-full border-t border-border/60 text-[13px]">
          <thead className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
            <tr>
              <th className="pb-2 pt-3 text-left font-medium">Tool</th>
              <th className="pb-2 pt-3 text-right font-medium">Calls</th>
              <th className="pb-2 pt-3 text-right font-medium">Errors</th>
              <th className="pb-2 pt-3 text-right font-medium">Avg</th>
            </tr>
          </thead>
          <tbody className="font-mono text-[12px] tabular-nums">
            {toolStats.map(([toolName, stats]) => (
              <tr key={toolName} className="border-t border-border/60">
                <td className="truncate py-[9px] pr-2">{toolName}</td>
                <td className="py-[9px] text-right">{stats.count}</td>
                <td className="py-[9px] text-right">{stats.errors}</td>
                <td className="py-[9px] text-right text-muted-foreground">{stats.avgLatencyMs} ms</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function TelemetryStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
        {label}
      </dt>
      <dd className="mt-1 text-[15px] font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
