"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ChevronLeft,
  Loader2,
  Play,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CoverageNotice } from "@/components/audit/coverage-notice";
import { RunButton, type RunButtonActiveStatus } from "@/components/audit/run-button";
import {
  parseRetryAfterSeconds,
  tooManyAttemptsMessage,
  useRetryAfter,
} from "@/hooks/use-retry-after";
import {
  RunConfirmDialog,
  isRunEstimate,
  type RunEstimate,
} from "@/components/audit/run-confirm-dialog";
import { ACTIVE_AUDIT_STATUSES, RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";
import { useActiveRuns } from "@/components/active-runs/active-runs-context";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import type { CleanupEffort } from "@/lib/findings/grade";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { SeverityBreakdown } from "@/components/redesign/primitives/severity-breakdown";
import { SpiderChart } from "@/components/redesign/primitives/spider-chart";
import { ScoreTrend } from "@/components/redesign/primitives/score-trend";
import { Section } from "@/components/redesign/primitives/section";
import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";
import { CompareAuditsButton } from "@/components/redesign/primitives/compare-audits-button";
import { EmptyProjectHero } from "@/components/redesign/projects/empty-project-hero";
import { BranchPicker } from "@/components/redesign/projects/branch-picker";
import { NextRunStrip } from "@/components/redesign/projects/next-run-strip";
import { DownloadFindingsButton } from "@/components/redesign/projects/download-findings-button";
import { DomainsTable } from "@/components/redesign/projects/domains-table";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import {
  DisconnectedBanner,
  GithubAppOffBanner,
  GithubNotLinkedBanner,
  toastGithubAccessRefusal,
} from "@/components/redesign/projects/disconnected-banner";
import { StatusProgressionBadge } from "@/components/redesign/projects/status-progression-badge";
import {
  EngineSelectorAdmin,
  type AuditEngineOption,
} from "@/components/projects/engine-selector-admin";
import {
  notAuditedReason,
  type DomainOutcome,
  type RunCoverage,
} from "@/lib/audit/coverage-message";
import { formatAuditEngineLabel } from "@/lib/audit/engine-labels";
import { OFF_MAIN_NOTE, OFF_MAIN_SHORT_NOTE, runSourceLabel } from "@/lib/audit/run-source-label";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { aggregateSeverityCounts } from "@/lib/redesign/aggregate-severity";
import { withProjectOrigin } from "@/lib/redesign/run-page-origin";
import { compareDomainsWorstFirst, gradeToScore } from "@/lib/redesign/severity";
import { DOMAIN_META } from "@/lib/domain-labels";
import { useSidebar } from "@/components/redesign";
import type { ProjectDisconnectReason } from "@/generated/prisma";

export interface DomainScore {
  domain: string;
  // Of the latest completed run. Null: the run did not include the domain.
  outcome?: DomainOutcome | null;
  score: number | null;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  findingsCount: number;
  severityCounts: {
    CRITICAL: number;
    HIGH: number;
    MEDIUM: number;
    LOW: number;
    INFO: number;
  };
}

interface ProjectDetail {
  id: string;
  name: string;
  repoPath: string;
  repoType: string;
  installationId: string | null;
  githubRepoId: string | null;
  disconnectedAt: string | null;
  // Set with disconnectedAt; a disconnect without a stored reason comes as
  // INSTALLATION_REMOVED.
  disconnectReason: ProjectDisconnectReason | null;
  // GitHub App projects only: false when the owner has no GitHub account
  // linked, so no audit can start. Null on the other sources.
  githubAccountLinked: boolean | null;
  useByok: boolean;
  branch: string;
  githubAppSlug?: string | null;
  repoStatus?: string;
  promptGenerationStatus?: string | null;
  promptGenerationError?: string | null;
  graphIndexError?: string | null;
  repoCloneError?: string | null;
  latestScores: DomainScore[];
  // How much of the latest completed run was audited. Null without such a run.
  coverage?: RunCoverage | null;
  // Live overall badge for the latest completed run (active set). The grade, the
  // score and the effort are null when that run is partial.
  liveGrade?: {
    grade: string | null;
    score: number | null;
    cleanupEffort: CleanupEffort | null;
    allClear: boolean;
  } | null;
  overallCleanupEffort?: CleanupEffort | null;
  latestCompletedRunId: string | null;
  // The run a comparative run on the main branch links: the latest completed one.
  comparativeBaselineRunId: string | null;
  // The same for each other branch that has a completed run.
  branchBaselines?: { branch: string; runId: string }[];
  // False for a plain folder: no branch picker. Missing means false.
  hasBranches?: boolean;
  // The domain under a single-domain re-audit. The run stays COMPLETED meanwhile.
  reauditingDomain?: string | null;
  auditEngineDefault?: AuditEngineOption;
  isSuperAdmin?: boolean;
  allowEngineSelect?: boolean;
  // The server sets it for role ADMIN. Missing means false.
  canConfigurePrompts?: boolean;
  budget?: {
    currentSpend: number;
    effectiveCap: number | null;
    estimatedFullRunCost: number;
  };
  auditRuns: {
    id: string;
    slug: string;
    // The per-project ordinal the run page shows. A failed run takes one too.
    runNumber: number | null;
    status: string;
    engine: string | null;
    engineModel: string | null;
    branch?: string | null;
    headSha?: string | null;
    // The run audited another branch than the main one: it changes no project number.
    offMain?: boolean;
    // A completed run's live score, the mean of its live domain scores (the API).
    // Null for a run off the main branch and for a partial run.
    trendScore?: number | null;
    // A run of the trend that left domains out: a gap, not a missing run.
    partial?: boolean;
    createdAt: string;
    completedAt: string | null;
  }[];
}

interface StartAuditRunOptions {
  confirmed?: boolean;
}

function isActiveStatus(status: string | null | undefined): status is RunButtonActiveStatus {
  if (!status) return false;
  return (ACTIVE_AUDIT_STATUSES as readonly string[]).includes(status);
}

export default function ProjectDashboardPage() {
  const { projectId, projectSlug, resolveRunId, resolveRunSlug } = useProjectRoute();
  const router = useRouter();
  const { setContext } = useSidebar();
  const { byProjectId } = useActiveRuns();
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [optimistic, setOptimistic] = useState(false);
  const { coolingDown, start: startCooldown } = useRetryAfter();
  const [justCompleted, setJustCompleted] = useState<{ runId: string } | null>(null);
  const previousActiveStatusRef = useRef<RunButtonActiveStatus | null>(null);
  // Comparative runs are opt-in. When checked, the next run links
  // the previous run and reconciles resolved / still-present findings.
  const [comparativeRun, setComparativeRun] = useState(false);
  // Null: the main branch. Not saved: the next run never lands on a feature branch
  // by accident.
  const [chosenBranch, setChosenBranch] = useState<string | null>(null);
  // The branch to send with the launch and its estimate. Null: the main branch.
  const launchBranch =
    project?.hasBranches && chosenBranch !== project.branch ? chosenBranch : null;
  const launchBaselineRunId = launchBranch
    ? (project?.branchBaselines?.find((baseline) => baseline.branch === launchBranch)?.runId ??
      null)
    : (project?.comparativeBaselineRunId ?? null);
  // The choice applies only while the branch has a run to compare with.
  const tracksChanges = comparativeRun && launchBaselineRunId !== null;
  const [runEstimate, setRunEstimate] = useState<RunEstimate | null>(null);
  const [runConfirmOpen, setRunConfirmOpen] = useState(false);
  const [pendingRunOptions, setPendingRunOptions] =
    useState<StartAuditRunOptions | null>(null);
  // Default to CLI so a misconfigured / pre-restart env can't silently bill
  // against the managed Anthropic key. Real default arrives on fetchProject
  // (auditEngineDefault) and overrides this; SDK only ships when explicitly
  // picked from the engine selector.
  const [selectedEngine, setSelectedEngine] =
    useState<AuditEngineOption>("claude_cli");
  const [selectedEngineModel, setSelectedEngineModel] = useState<string>(
    defaultOpenRouterModelId()
  );

  const fetchProject = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}`);
      if (!res.ok) {
        router.push("/projects");
        return;
      }
      const data = await res.json();
      setProject(data);
      setSelectedEngine(data.auditEngineDefault ?? "claude_cli");
      setSelectedEngineModel(defaultOpenRouterModelId());
    } finally {
      setLoading(false);
    }
  }, [projectId, router]);

  useEffect(() => {
    fetchProject();
  }, [fetchProject]);

  const activeRun = useMemo(() => {
    if (!project) return null;
    const run = project.auditRuns.find((r) => isActiveStatus(r.status));
    if (!run) return null;
    return { id: run.id, status: run.status as RunButtonActiveStatus };
  }, [project]);

  // Until an audit completes, the dashboard has nothing to show: it would read
  // "No grade yet · run #0" and the audit would look stuck. The in-flight
  // run's page shows its progress, so the project opens there instead.
  // RUN_SLOT_STATUSES, not ACTIVE_AUDIT_STATUSES: a run waiting for checklist
  // approval is approved on its own page.
  const firstRun = useMemo(() => {
    if (!project) return null;
    if (project.auditRuns.some((run) => run.status === "COMPLETED")) return null;
    return (
      project.auditRuns.find((run) =>
        (RUN_SLOT_STATUSES as readonly string[]).includes(run.status)
      ) ?? null
    );
  }, [project]);
  const firstRunHref = firstRun ? `/projects/${projectSlug}/runs/${firstRun.slug}` : null;
  // The layout loads the run slug→id map once, and the run page 404s on a slug
  // that is not in it. A run started after that (another tab, or picked up by
  // the active-runs poll) needs a layout refresh first. The replace waits for
  // the refreshed map: a navigation discards a refresh that is still pending.
  const layoutKnowsFirstRun = firstRun ? resolveRunId(firstRun.slug) === firstRun.id : false;

  useEffect(() => {
    if (!firstRunHref) return;
    if (layoutKnowsFirstRun) router.replace(firstRunHref);
    else router.refresh();
  }, [firstRunHref, layoutKnowsFirstRun, router]);

  const sharedActiveFromContext = project ? byProjectId.get(project.id) ?? null : null;

  // The optimistic "starting" state ends once a real active run shows up.
  // React adjusts the state during render here, not in an effect.
  if (optimistic && (activeRun || sharedActiveFromContext)) {
    setOptimistic(false);
  }

  useEffect(() => {
    if (!project) return;
    const latest = project.auditRuns[0];
    const prev = previousActiveStatusRef.current;
    const current = latest && isActiveStatus(latest.status) ? (latest.status as RunButtonActiveStatus) : null;

    if (
      prev &&
      isActiveStatus(prev) &&
      latest &&
      latest.status === "COMPLETED"
    ) {
      setJustCompleted({ runId: latest.id });
      toast.success("Audit complete");
    }
    previousActiveStatusRef.current = current;
  }, [project]);

  useEffect(() => {
    if (!project) return;
    const hasActive =
      activeRun !== null || sharedActiveFromContext !== null || Boolean(project.reauditingDomain);
    if (!hasActive) return;
    const interval = setInterval(() => {
      fetchProject();
    }, 5000);
    return () => clearInterval(interval);
  }, [project, activeRun, sharedActiveFromContext, fetchProject]);

  // The run behind the headline. With no completed run on the main branch, the
  // newest run only dates the page: its grade is not the project's.
  const headlineRun =
    project?.auditRuns.find((run) => run.id === project.latestCompletedRunId) ?? null;
  const offMainRuns = (project?.auditRuns ?? []).filter(
    (run) => run.status === "COMPLETED" && run.offMain
  );
  // A grade exists only for the main branch, so these runs give the project none.
  const hasOnlyOffMainRuns = headlineRun === null && offMainRuns.length > 0;
  // A run keeps the flag it was launched with. When the owner makes an audited
  // branch the main branch, its earlier runs still do not count, so the empty
  // states say "since", not "no run on this branch".
  const offMainRunsOnMainBranch =
    hasOnlyOffMainRuns && offMainRuns.some((run) => run.branch === project?.branch);
  const latestRun = headlineRun ?? project?.auditRuns[0] ?? null;
  // A partial run has no overall grade: the coverage stands in its place.
  const partialCoverage =
    project?.coverage && !project.coverage.complete ? project.coverage : null;
  const scoredDomains = useMemo(
    () => (project?.latestScores ?? []).filter((domain) => domain.grade !== null),
    [project?.latestScores]
  );
  // A domain without a grade has no place in "worst first". The ones the run left
  // out come first, to act on; the ones that were not in the run come last.
  const sortedDomains = useMemo(() => {
    const byLabel = (a: DomainScore, b: DomainScore) =>
      domainLabel(a.domain).localeCompare(domainLabel(b.domain));
    const ungraded = (project?.latestScores ?? []).filter((domain) => domain.grade === null);
    return [
      ...ungraded.filter((domain) => notAuditedText(domain) !== null).sort(byLabel),
      ...[...scoredDomains].sort((a, b) =>
        compareDomainsWorstFirst(
          { label: domainLabel(a.domain), score: a.score, grade: a.grade, findingCount: a.findingsCount },
          { label: domainLabel(b.domain), score: b.score, grade: b.grade, findingCount: b.findingsCount }
        )
      ),
      ...ungraded.filter((domain) => notAuditedText(domain) === null).sort(byLabel),
    ];
  }, [project?.latestScores, scoredDomains]);
  const severityTotals = aggregateSeverityCounts((project?.latestScores ?? []).map((domain) => domain.severityCounts));
  const totalFindings = (project?.latestScores ?? []).reduce((sum, domain) => sum + domain.findingsCount, 0);

  // Same target as a Domains table row: the domain in the latest completed run.
  const sidebarRunSlug = project?.latestCompletedRunId
    ? resolveRunSlug(project.latestCompletedRunId)
    : undefined;

  useEffect(() => {
    if (!project) return;
    setContext({
      kind: "domains",
      items: sortedDomains.map((domain) => ({
        id: domain.domain,
        label: domainLabel(domain.domain),
        grade: domain.grade,
        cleanupEffort: domain.cleanupEffort,
        score: domain.score,
        notAudited: notAuditedText(domain) !== null,
        count: domain.findingsCount,
        href: sidebarRunSlug
          ? withProjectOrigin(
              `/projects/${projectSlug}/runs/${sidebarRunSlug}/domains/${domain.domain.toLowerCase()}`
            )
          : undefined,
      })),
    });
    return () => setContext({ kind: null });
  }, [project, setContext, sortedDomains, sidebarRunSlug, projectSlug]);

  async function retryGraphIndex() {
    if (!project) return;
    try {
      const res = await fetch(`/api/projects/${project.id}/graph/retry`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) {
        toastGithubAccessRefusal(data, "Could not retry indexing", {
          githubAppEnabled: Boolean(project.githubAppSlug),
        });
        return;
      }
      toast.success("Graph indexing re-queued");
      fetchProject();
    } catch {
      toast.error("Network error while retrying indexing");
    }
  }

  async function fetchRunEstimate(
    projectId: string,
    engine?: AuditEngineOption,
    engineModel?: string,
    branch?: string | null
  ): Promise<RunEstimate | null> {
    try {
      const searchParams = new URLSearchParams();
      if (engine) searchParams.set("engine", engine);
      if (engine === "openrouter" && engineModel) {
        searchParams.set("model", engineModel);
      }
      if (branch) searchParams.set("branch", branch);
      const query = searchParams.toString();
      const res = await fetch(
        `/api/projects/${projectId}/runs/estimate${query ? `?${query}` : ""}`
      );
      if (!res.ok) return null;
      const data: unknown = await res.json();
      return isRunEstimate(data) ? data : null;
    } catch {
      return null;
    }
  }

  async function startAuditRun(options?: StartAuditRunOptions) {
    if (!project) return;
    if (optimistic || activeRun || coolingDown) return;

    // A comparative run always has a prior completed run, so it is never the
    // first-run case the confirm dialog guards — skip the estimate pre-check.
    if (!options?.confirmed && !tracksChanges) {
      const estimate = await fetchRunEstimate(
        project.id,
        project.allowEngineSelect ? selectedEngine : undefined,
        project.allowEngineSelect && selectedEngine === "openrouter"
          ? selectedEngineModel
          : undefined,
        launchBranch
      );
      if (estimate?.isFirstRun) {
        setRunEstimate(estimate);
        setPendingRunOptions(options ?? {});
        setRunConfirmOpen(true);
        return;
      }
    }

    setOptimistic(true);
    try {
      const res = await fetch(`/api/projects/${project.id}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          triggeredBy: "manual",
          ...(launchBranch ? { branch: launchBranch } : {}),
          ...(tracksChanges ? { comparative: true } : {}),
          ...(project.allowEngineSelect ? { engine: selectedEngine } : {}),
          ...(project.allowEngineSelect && selectedEngine === "openrouter"
            ? { engineModel: selectedEngineModel }
            : {}),
        }),
      });
      if (res.status === 429) {
        setOptimistic(false);
        const seconds = parseRetryAfterSeconds(res);
        startCooldown(seconds);
        toast.error(tooManyAttemptsMessage(seconds));
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        setOptimistic(false);
        toastGithubAccessRefusal(data, "Could not start audit run", {
          githubAppEnabled: Boolean(project.githubAppSlug),
        });
        return;
      }
      setChosenBranch(null);
      // The just-created run isn't in the layout's slug→id map yet (loaded when
      // this page mounted), so refresh re-runs the server layout before/after we
      // land on the new run's slug URL.
      router.push(
        data.slug
          ? `/projects/${projectSlug}/runs/${data.slug}`
          : `/projects/${projectSlug}`
      );
      router.refresh();
    } catch (error) {
      setOptimistic(false);
      toast.error(error instanceof Error ? error.message : "Could not start audit run");
    }
  }

  function confirmPendingRun() {
    const options = pendingRunOptions ?? {};
    setRunConfirmOpen(false);
    setPendingRunOptions(null);
    void startAuditRun({ ...options, confirmed: true });
  }

  // Keep the skeleton up while the redirect to the first run lands.
  if (loading || firstRunHref) {
    return (
      <LoadingSkeleton
        label="Loading project"
        className="h-80 animate-pulse rounded-[12px] bg-muted"
      />
    );
  }
  if (!project) return null;

  const canConfigurePrompts = project.canConfigurePrompts === true;

  if (project.auditRuns.length === 0) {
    return (
      <>
        <div className="space-y-6">
          <div>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <Link
                href="/projects"
                className="flex items-center gap-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                <ChevronLeft className="h-3 w-3" />
                Projects
              </Link>
              <span className="font-mono text-[11px] text-muted-foreground">/</span>
              <span className="font-mono text-[11px] text-foreground">{project.name}</span>
              <BreadcrumbCrumb variant="branch">{project.branch}</BreadcrumbCrumb>
              <BreadcrumbCrumb variant="new">NEW</BreadcrumbCrumb>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h1 className="text-3xl font-semibold tracking-tight-2">{project.name}</h1>
              <div className="flex flex-wrap items-center gap-2">
                {project.allowEngineSelect && (
                  <EngineSelectorAdmin
                    value={selectedEngine}
                    model={selectedEngineModel}
                    onChange={setSelectedEngine}
                    onModelChange={setSelectedEngineModel}
                  />
                )}
                {canConfigurePrompts && (
                  <Button variant="outline" asChild>
                    <Link href={`/projects/${projectSlug}/prompts`}>
                      <SlidersHorizontal className="mr-2 h-4 w-4" />
                      Configure prompts
                    </Link>
                  </Button>
                )}
                <ProjectSettingsLink projectSlug={projectSlug} />
                <Button
                  onClick={() => startAuditRun()}
                  disabled={optimistic || coolingDown}
                >
                  {optimistic ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <Play className="mr-2 h-4 w-4" />
                  )}
                  Run first audit
                </Button>
              </div>
            </div>
          </div>
          <EmptyProjectHero
            projectName={project.name}
            projectSlug={projectSlug}
            onRun={startAuditRun}
            running={optimistic}
            canConfigurePrompts={canConfigurePrompts}
          />
          <ProjectSourceBanner project={project} onSourceUpdated={fetchProject} />
        </div>
        <RunConfirmDialog
          open={runConfirmOpen}
          onOpenChange={setRunConfirmOpen}
          estimate={runEstimate}
          onConfirm={confirmPendingRun}
          confirming={optimistic}
          useByok={project.useByok}
          effectiveCapUsd={project.budget?.effectiveCap ?? null}
        />
      </>
    );
  }

  // Chronological list of completed runs (oldest → newest). The stored run number
  // wins: a failed run takes a number, so the position is only a fallback.
  const completedRunsChrono = [...project.auditRuns]
    .filter((run) => run.status === "COMPLETED")
    .reverse()
    .map((run, index) => ({
      ...run,
      runNumber: run.runNumber ?? index + 1,
      engineLabel: formatAuditEngineLabel(run.engine, run.engineModel),
    }));
  const latestIndex = latestRun
    ? completedRunsChrono.findIndex((run) => run.id === latestRun.id)
    : -1;
  const latestRunNumber =
    latestIndex >= 0
      ? (completedRunsChrono[latestIndex]?.runNumber ?? completedRunsChrono.length)
      : completedRunsChrono.length;
  const baselineRunNumber =
    completedRunsChrono.find((run) => run.id === launchBaselineRunId)?.runNumber ?? null;
  // The trend, like the grade, counts the runs on the main branch only.
  const trendRuns = completedRunsChrono.filter((run) => !run.offMain);
  const firstRunDate = trendRuns[0]?.completedAt ?? trendRuns[0]?.createdAt ?? null;
  const lastRunDateIso = latestRun?.completedAt ?? latestRun?.createdAt ?? null;
  const latestCompletedRunId = project.latestCompletedRunId;
  const latestRunSlug = resolveRunSlug(latestCompletedRunId ?? undefined);
  // The live grade and score of the latest completed run. Null means no grade:
  // a stored grade or a mean of some domains must not stand in for it.
  const liveOverallGrade = project.liveGrade?.grade ?? null;
  const liveOverallScore = project.liveGrade?.score ?? null;
  const domainHref = (domain: string) =>
    withProjectOrigin(
      `/projects/${projectSlug}/runs/${latestRunSlug}/domains/${domain.toLowerCase()}`
    );
  const domainLinks = latestCompletedRunId && latestRunSlug ? domainHref : undefined;

  function formatShortDate(iso: string | null): string | null {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  }

  return (
    <>
      <div className="space-y-4">
        <section className="rounded-[16px] border bg-card p-6">
        <div className="flex flex-col gap-5 md:flex-row md:items-start md:justify-between">
          <div className="flex min-w-0 items-center gap-5">
            {!partialCoverage && <GradePill grade={liveOverallGrade} size="xl" />}
            <div className="min-w-0">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <BreadcrumbCrumb variant="branch">{project.branch}</BreadcrumbCrumb>
                <StatusProgressionBadge
                  repoStatus={project.repoStatus}
                  promptGenerationStatus={project.promptGenerationStatus}
                  latestRunStatus={project.auditRuns[0]?.status ?? null}
                />
                {project.repoStatus === "FAILED" && project.graphIndexError && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={retryGraphIndex}
                  >
                    Retry indexing
                  </Button>
                )}
              </div>
              <h1 className="text-3xl font-semibold tracking-tight-2">{project.name}</h1>
              {hasOnlyOffMainRuns ? (
                <>
                  <p className="mt-1 text-sm text-muted-foreground">
                    <strong className="text-foreground">No grade yet.</strong>{" "}
                    {offMainRunsOnMainBranch ? (
                      <>
                        Runs started before{" "}
                        <span className="font-mono text-foreground">{project.branch}</span> became
                        the main branch do not count in the project grade. None started since is
                        complete.
                      </>
                    ) : (
                      <>
                        Only runs on{" "}
                        <span className="font-mono text-foreground">{project.branch}</span> count
                        in the project grade, and none is complete.
                      </>
                    )}
                  </p>
                  <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
                    {project.repoPath}
                  </p>
                </>
              ) : (
                <>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {partialCoverage && partialCoverage.planned === 0 ? (
                      "The latest audit recorded no domain. Start a new audit to give this project a grade."
                    ) : partialCoverage ? (
                      `Re-audit the ${
                        partialCoverage.notEvaluated.length === 1 ? "domain" : "domains"
                      } below to give this project a grade.`
                    ) : liveOverallScore === null ? (
                      <>
                        <strong className="text-foreground">No grade yet.</strong> No audit run is
                        complete.
                      </>
                    ) : (
                      <>
                        Score{" "}
                        <strong className="text-foreground">{liveOverallScore} / 100</strong>
                      </>
                    )}
                  </p>
                  <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground [overflow-wrap:anywhere]">
                    run #{latestRunNumber}
                    {formatShortDate(lastRunDateIso) && ` · ${formatShortDate(lastRunDateIso)}`}
                    {` · ${totalFindings} findings`}
                    {` · ${project.repoPath}`}
                  </p>
                  <CoverageNotice coverage={partialCoverage} hrefFor={domainLinks} className="mt-3" />
                </>
              )}
            </div>
          </div>
          <div className="flex flex-col gap-2 md:items-end">
            <nav aria-label="Project" className="flex flex-wrap gap-1 md:justify-end">
              <CompareAuditsButton
                projectSlug={projectSlug}
                completedRunCount={completedRunsChrono.length}
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
              />
              {canConfigurePrompts && (
                <Button variant="ghost" size="sm" className="text-muted-foreground" asChild>
                  <Link href={`/projects/${projectSlug}/prompts`}>
                    <SlidersHorizontal />
                    Configure prompts
                  </Link>
                </Button>
              )}
              <ProjectSettingsLink projectSlug={projectSlug} quiet />
            </nav>
            {latestCompletedRunId && (
              <DownloadFindingsButton
                // A new completed run remounts the button, so an open dialog
                // never keeps the counts and selection of the old run.
                key={latestCompletedRunId}
                runId={latestCompletedRunId}
                runNumber={latestRunNumber}
                partialArchive={partialCoverage !== null}
                label="Download all findings"
                className="self-start md:self-end"
              />
            )}
          </div>
        </div>
        <NextRunStrip
          busy={Boolean(activeRun) || optimistic}
          engineSelector={
            project.allowEngineSelect ? (
              <EngineSelectorAdmin
                value={selectedEngine}
                model={selectedEngineModel}
                onChange={setSelectedEngine}
                onModelChange={setSelectedEngineModel}
              />
            ) : null
          }
          branchPicker={
            project.hasBranches ? (
              <BranchPicker
                projectId={project.id}
                mainBranch={project.branch}
                value={launchBranch ?? project.branch}
                onChange={setChosenBranch}
              />
            ) : null
          }
          trackChanges={comparativeRun}
          onTrackChangesChange={setComparativeRun}
          baselineRunNumber={baselineRunNumber}
          branchWithoutBaseline={
            completedRunsChrono.length > 0 ? (launchBranch ?? project.branch) : null
          }
        >
          <RunButton
            projectId={project.id}
            activeRun={activeRun}
            justCompleted={justCompleted}
            optimistic={optimistic || coolingDown}
            onRun={startAuditRun}
            useByok={project.useByok}
            effectiveCapUsd={project.budget?.effectiveCap ?? null}
            estimateEngine={project.allowEngineSelect ? selectedEngine : undefined}
            estimateModel={
              project.allowEngineSelect && selectedEngine === "openrouter"
                ? selectedEngineModel
                : null
            }
            comparative={tracksChanges}
            branch={launchBranch}
          />
        </NextRunStrip>
      </section>

      <ProjectSourceBanner project={project} onSourceUpdated={fetchProject} />

      {/* Zero findings here would read as a clean audit of the main branch. */}
      {!hasOnlyOffMainRuns && (
        <Section
          title="Last run · all findings"
          hint={`run #${latestRunNumber}${
            formatShortDate(lastRunDateIso) ? ` · ${formatShortDate(lastRunDateIso)}` : ""
          }`}
        >
          <SeverityBreakdown
            counts={severityTotals}
            footerHref={
              project.latestCompletedRunId && latestRunSlug
                ? withProjectOrigin(`/projects/${projectSlug}/runs/${latestRunSlug}/findings`)
                : undefined
            }
            runLabel={`Run #${latestRunNumber}`}
          />
        </Section>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[1fr_minmax(380px,440px)]">
        <Section
          title="Domains"
          hint={
            hasOnlyOffMainRuns
              ? offMainRunsOnMainBranch
                ? `No completed audit since ${project.branch} became the main branch`
                : `No completed audit on ${project.branch}`
              : partialCoverage
                ? `${sortedDomains.length} areas`
                : `${sortedDomains.length} areas · click any to drill in`
          }
          action={
            <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
              {partialCoverage ? (
                // On a phone the longer label would cut the hint next to it.
                <>
                  <span className="max-sm:hidden">Sort: </span>not audited first ▾
                </>
              ) : (
                "Sort: worst first ▾"
              )}
            </span>
          }
        >
          <DomainsTable
            rows={sortedDomains.map((domain) => ({
              domain: domain.domain,
              label: domainLabel(domain.domain),
              grade: domain.grade,
              severityCounts: domain.severityCounts,
              reauditing: domain.domain === project.reauditingDomain,
              notAudited: notAuditedText(domain),
            }))}
            hrefFor={domainLinks}
          />
        </Section>

        <div className="space-y-4">
          {!hasOnlyOffMainRuns && (
            <Section
              title="Code quality matrix"
              hint={
                partialCoverage
                  ? `${partialCoverage.evaluated} of ${partialCoverage.planned} domains`
                  : `${scoredDomains.length || sortedDomains.length} domains`
              }
            >
              <SpiderChart
                current={domainsToAxes(scoredDomains)}
                score={liveOverallScore}
                grade={liveOverallGrade}
              />
            </Section>
          )}

          <Section
            title="Score evolution"
            hint={`${trendRuns.length} runs${
              formatShortDate(firstRunDate) ? ` · since ${formatShortDate(firstRunDate)}` : ""
            }`}
          >
            <ScoreTrend
              emptyMessage={
                hasOnlyOffMainRuns
                  ? offMainRunsOnMainBranch
                    ? `No runs since ${project.branch} became the main branch`
                    : `No runs on ${project.branch} yet`
                  : undefined
              }
              runs={trendRuns.flatMap((run) =>
                // The API's live score, the hero's formula: never the worst
                // stored grade converted to a score. A partial run has none and
                // leaves a gap.
                run.partial || typeof run.trendScore === "number"
                  ? [
                      {
                        id: run.id,
                        runNumber: run.runNumber,
                        score: run.partial ? null : (run.trendScore ?? null),
                        label: run.engineLabel,
                      },
                    ]
                  : []
              )}
            />
            {completedRunsChrono.length > 0 ? (
              <div className="mt-3 flex flex-wrap gap-2">
                {completedRunsChrono
                  .slice(-6)
                  .reverse()
                  .map((run) => {
                    const source = runSourceLabel(run);
                    return (
                      <Link
                        key={`history-${run.id}`}
                        href={`/projects/${projectSlug}/runs/${run.slug}`}
                        title={run.offMain ? OFF_MAIN_NOTE : undefined}
                        className="inline-flex max-w-full items-center gap-2 rounded-md border bg-background px-2.5 py-1.5 text-xs text-muted-foreground transition hover:border-foreground/20 hover:text-foreground"
                      >
                        <span className="font-mono">#{run.runNumber}</span>
                        <span>{run.engineLabel || "Unknown engine"}</span>
                        {source && <span className="min-w-0 truncate font-mono">{source}</span>}
                        {run.offMain && <span className="shrink-0">{OFF_MAIN_SHORT_NOTE}</span>}
                      </Link>
                    );
                  })}
              </div>
            ) : null}
          </Section>
        </div>
      </div>
      </div>
      <RunConfirmDialog
        open={runConfirmOpen}
        onOpenChange={setRunConfirmOpen}
        estimate={runEstimate}
        onConfirm={confirmPendingRun}
        confirming={optimistic}
        useByok={project.useByok}
        effectiveCapUsd={project.budget?.effectiveCap ?? null}
      />
    </>
  );
}

// Why no audit can start on this project, in one place: a disconnected source
// first (its reason picks the text and the actions), then a GitHub App project
// on an instance whose GitHub App is off, then a GitHub App project whose owner
// has no GitHub account linked. With the App off no GitHub sign-in exists, so
// Connect GitHub would not help.
function ProjectSourceBanner({
  project,
  onSourceUpdated,
}: {
  project: ProjectDetail;
  onSourceUpdated: () => void;
}) {
  if (project.disconnectedAt) {
    return (
      <DisconnectedBanner
        project={project}
        githubAppSlug={project.githubAppSlug}
        onSourceUpdated={onSourceUpdated}
      />
    );
  }
  if (project.repoType === "github_app" && !project.githubAppSlug) {
    return <GithubAppOffBanner project={project} onSourceUpdated={onSourceUpdated} />;
  }
  if (project.githubAccountLinked === false) return <GithubNotLinkedBanner />;
  return null;
}

// The only way into Project Settings (branch, source, budget, BYOK, delete).
// Every owner sees it: the settings page has no role gate.
// `quiet`: the ghost style of the project links in the hero, next to the
// Next run strip.
function ProjectSettingsLink({ projectSlug, quiet = false }: { projectSlug: string; quiet?: boolean }) {
  if (quiet) {
    return (
      <Button variant="ghost" size="sm" className="text-muted-foreground" asChild>
        <Link href={`/projects/${projectSlug}/settings`}>
          <Settings />
          Settings
        </Link>
      </Button>
    );
  }
  return (
    <Button variant="outline" asChild>
      <Link href={`/projects/${projectSlug}/settings`}>
        <Settings className="mr-2 h-4 w-4" />
        Settings
      </Link>
    </Button>
  );
}

function domainLabel(domain: string) {
  return DOMAIN_META[domain]?.label ?? domain;
}

// Why the latest completed run has no grade for the domain. Null when it has one,
// and when the domain was not in the run.
function notAuditedText(domain: DomainScore): string | null {
  return domain.outcome === "FAILED" || domain.outcome === "MISSING"
    ? notAuditedReason(domain.outcome, null)
    : null;
}

// Axes are the run's real domains, not a fixed 16 —
// `latestScores` is already data-driven, so this never truncates.
// Pass graded domains only: a domain without a grade has no point to draw.
export function domainsToAxes(domains: DomainScore[]) {
  return domains.map((domain) => ({
    id: domain.domain,
    label: domainLabel(domain.domain),
    score: domain.score ?? gradeToScore(domain.grade),
  }));
}
