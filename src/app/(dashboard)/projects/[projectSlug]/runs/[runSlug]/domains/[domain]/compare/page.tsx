"use client";

import { ChevronRight, FolderGit2 } from "lucide-react";
import Link from "next/link";
import { notFound, useParams, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { DomainCompareHeading, DomainCompareView } from "@/components/redesign/domain-compare/domain-compare-view";
import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import { Button } from "@/components/ui/button";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import type { DomainCompareResponse, DomainHistoryResponse } from "@/lib/audit/domain-match/compare-types";
import { DOMAIN_META } from "@/lib/domain-labels";

const POLL_INTERVAL_MS = 3_000;
const MATCH_NOT_STARTED = "Matching couldn’t start. Try again.";

type MatchResult = DomainCompareResponse | "conflict";
interface MatchAttempt {
  automaticPosts: number;
  automaticConflict: boolean;
  request: Promise<MatchResult> | null;
}

interface ComparisonState {
  data: DomainCompareResponse | null;
  matching: boolean;
  error?: string;
  /** A poll failed: `data` is the last comparison that loaded, and polling goes on. */
  refreshFailed?: boolean;
}

class ResponseError extends Error {
  constructor(readonly status: number) {
    super(`Request failed (${status})`);
  }
}

/** fetch itself rejected: the network failed, not the server. */
class NetworkError extends Error {
  constructor(cause: unknown) {
    super("Network request failed", { cause });
  }
}

async function readResponse<T>(response: Response): Promise<T> {
  if (!response.ok) throw new ResponseError(response.status);
  // A body cut off while it loads is a network failure; a body that is not
  // JSON (a sign-in page) throws a SyntaxError from the parse.
  const body = await response.text().catch((cause: unknown) => {
    throw new NetworkError(cause);
  });
  return JSON.parse(body) as T;
}

// A later poll can succeed after these. A 4xx, a sign-in page or an
// unexpected body stays the same however often the page asks again.
function isTransientFailure(error: unknown) {
  if (error instanceof NetworkError) return true;
  return error instanceof ResponseError && (error.status >= 500 || error.status === 429);
}

function historyErrorMessage(error: unknown, domainLabel: string) {
  if (error instanceof ResponseError && error.status === 404) return `This run has no ${domainLabel} result to compare.`;
  if (error instanceof ResponseError && error.status === 400) return "This page doesn’t name an audit domain.";
  return "Couldn’t load the domain’s audit history. Refresh the page to try again.";
}

export default function DomainComparePage() {
  const { runSlug, domain: domainSlug } = useParams<{ runSlug: string; domain: string }>();
  const { projectSlug, resolveRunId } = useProjectRoute();
  const runId = resolveRunId(runSlug);
  if (!runId) notFound();

  const domain = domainSlug.toUpperCase();
  const domainLabel = DOMAIN_META[domain]?.label ?? domain;
  const projectHref = `/projects/${projectSlug}`;
  const runHref = `${projectHref}/runs/${runSlug}`;
  const domainHref = `${runHref}/domains/${encodeURIComponent(domainSlug.toLowerCase())}`;
  const apiBase = `/api/runs/${encodeURIComponent(runId)}/domains/${encodeURIComponent(domain)}`;

  return (
    <div className="mx-auto max-w-[1100px] space-y-5">
      <DomainHistory
        key={apiBase}
        apiBase={apiBase}
        projectHref={projectHref}
        runHref={runHref}
        domainHref={domainHref}
        domainLabel={domainLabel}
      />
    </div>
  );
}

function CompareBreadcrumb({ projectHref, runHref, run }: {
  projectHref: string;
  runHref: string;
  run: DomainHistoryResponse["run"] | null;
}) {
  // The labels come from the history response, so they match the domain page.
  // Until it loads, the crumbs name what they link to.
  return (
    <nav aria-label="Current project and audit run" className="flex flex-wrap items-center gap-1.5 border-b border-border/70 pb-3">
      <Link href={projectHref}>
        <BreadcrumbCrumb><FolderGit2 className="size-3" aria-hidden="true" /> {run?.projectName ?? "Project"}</BreadcrumbCrumb>
      </Link>
      <ChevronRight className="size-3 text-muted-foreground" aria-hidden="true" />
      <Link href={runHref}>
        <BreadcrumbCrumb>{run?.runNumber != null ? `Run #${run.runNumber}` : "Run"}</BreadcrumbCrumb>
      </Link>
    </nav>
  );
}

function DomainHistory({ apiBase, projectHref, runHref, domainHref, domainLabel }: {
  apiBase: string;
  projectHref: string;
  runHref: string;
  domainHref: string;
  domainLabel: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedOlder = searchParams.get("older");
  const [history, setHistory] = useState<DomainHistoryResponse | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyVersion, setHistoryVersion] = useState(0);
  // Counts the loaded histories. The comparison remounts on a new history,
  // never on the request for one: it must not read before the rail is current.
  const [historyLoads, setHistoryLoads] = useState(0);
  const [liveReplaced, setLiveReplaced] = useState(false);
  const [attempts] = useState(() => new Map<string, MatchAttempt>());

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const response = await fetch(`${apiBase}/history`, { signal });
        const next = await readResponse<DomainHistoryResponse>(response);
        if (!signal.aborted) {
          setHistory(next);
          setHistoryLoads((loads) => loads + 1);
        }
      } catch (error) {
        if (!signal.aborted) setHistoryError(historyErrorMessage(error, domainLabel));
      }
    })();
    return () => controller.abort();
  }, [apiBase, domainLabel, historyVersion]);

  // A re-audit of this domain replaced the live result the rail shows. Read the
  // history again: the default older result is then the one it replaced.
  const reloadHistory = useCallback(() => {
    setLiveReplaced(true);
    setHistoryVersion((version) => version + 1);
  }, []);

  const header = (
    <>
      <CompareBreadcrumb projectHref={projectHref} runHref={runHref} run={history?.run ?? null} />
      <DomainCompareHeading domainLabel={domainLabel} />
    </>
  );

  if (historyError) return <>{header}<ComparisonError message={historyError} /></>;
  if (!history) {
    return <>{header}<LoadingSkeleton label="Loading audit history" className="h-40 animate-pulse rounded-[12px] bg-muted" /></>;
  }

  const older = history.history.find((entry) => entry.resultId === requestedOlder) ?? history.history[0];
  if (!older) {
    return (
      <>
        {header}
        <DomainCompareView history={history} data={null} selectedOlderId="" onSelectOlder={() => {}} onRetry={() => {}} retrying={false} />
        <Button asChild variant="outline"><Link href={domainHref}>Back to {domainLabel}</Link></Button>
      </>
    );
  }

  function selectOlder(resultId: string) {
    if (resultId === older.resultId) return;
    const query = new URLSearchParams(searchParams.toString());
    query.set("older", resultId);
    router.replace(`${domainHref}/compare?${query}`, { scroll: false });
  }

  return (
    <>
      {header}
      {liveReplaced && (
        <p role="status" className="text-sm text-muted-foreground">
          This domain was re-audited. The comparison now uses the new live result.
        </p>
      )}
      <DomainComparison
        key={`${historyLoads}:${older.resultId}`}
        compareUrl={`${apiBase}/compare/${encodeURIComponent(older.resultId)}`}
        history={history}
        olderId={older.resultId}
        onSelectOlder={selectOlder}
        onLiveReplaced={reloadHistory}
        attempts={attempts}
      />
    </>
  );
}

function DomainComparison({ compareUrl, history, olderId, onSelectOlder, onLiveReplaced, attempts }: {
  compareUrl: string;
  history: DomainHistoryResponse;
  olderId: string;
  onSelectOlder: (resultId: string) => void;
  onLiveReplaced: () => void;
  attempts: Map<string, MatchAttempt>;
}) {
  const liveId = history.live.resultId;
  const [state, setState] = useState<ComparisonState>({ data: null, matching: false });
  const retry = useRef<(() => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let poll: ReturnType<typeof setTimeout> | undefined;
    let current: DomainCompareResponse | null = null;

    function schedulePoll() {
      poll = setTimeout(loadComparison, POLL_INTERVAL_MS);
    }

    // Returns false when the comparison is for another live result: the rail
    // is out of date, so nothing on screen may act on it.
    function acceptComparison(data: DomainCompareResponse) {
      if (data.older.resultId !== olderId) throw new Error("Unexpected comparison result");
      if (data.live.resultId !== liveId) {
        onLiveReplaced();
        return false;
      }
      current = data;
      const { inProgress, reauditRunning, status } = data.match;
      // A re-audit anywhere in the project blocks new matching, not the
      // comparison already stored. Wait only when there is nothing to show.
      const waiting = inProgress || (reauditRunning && status === "NONE" && data.blocked === null);
      setState({ data, matching: waiting });
      if (inProgress || reauditRunning) schedulePoll();
      return true;
    }

    function attemptFor(data: DomainCompareResponse) {
      const key = `${data.live.resultId}:${olderId}`;
      let attempt = attempts.get(key);
      if (!attempt) {
        attempt = { automaticPosts: 0, automaticConflict: false, request: null };
        attempts.set(key, attempt);
      }
      return attempt;
    }

    async function submitMatch(data: DomainCompareResponse, attempt: MatchAttempt, automatic: boolean) {
      if (signal.aborted) return;
      setState({ data, matching: true });

      try {
        // A started POST can finish on the server after navigation. Share its
        // promise on reselection while keeping polling and updates local.
        if (!attempt.request) {
          if (automatic) attempt.automaticPosts += 1;
          attempt.automaticConflict = false;
          attempt.request = fetch(`${compareUrl}/match`, { method: "POST" })
            .then<MatchResult>((response) => {
              if (response.status === 409) {
                attempt.automaticConflict = automatic;
                return "conflict";
              }
              return readResponse<DomainCompareResponse>(response);
            })
            .finally(() => { attempt.request = null; });
        }

        const next = await attempt.request;
        if (signal.aborted) return;
        if (next === "conflict") {
          schedulePoll();
        } else if (acceptComparison(next)) {
          if (next.match.status === "NONE" && next.blocked === null && !next.match.inProgress && !next.match.reauditRunning) {
            setState({ data: next, matching: false, error: MATCH_NOT_STARTED });
          }
        }
      } catch {
        if (!signal.aborted) setState({ data, matching: false, error: "Couldn’t match findings. Try again." });
      }
    }

    async function loadComparison() {
      try {
        const response = await fetch(compareUrl, { signal }).catch((cause: unknown) => {
          throw new NetworkError(cause);
        });
        const data = await readResponse<DomainCompareResponse>(response);
        if (signal.aborted || !acceptComparison(data)) return;
        if (data.blocked || data.match.inProgress || data.match.reauditRunning) return;

        const attempt = attemptFor(data);
        if (attempt.request && (data.match.status !== "COMPLETED" || data.match.stale)) {
          void submitMatch(data, attempt, false);
        } else if (data.match.status === "NONE") {
          // A 409 rejected the automatic POST. Once the server is idle,
          // allow one more attempt, even if nothing was written for the pair.
          if (attempt.automaticPosts === 0 || (attempt.automaticPosts === 1 && attempt.automaticConflict)) {
            void submitMatch(data, attempt, true);
          } else {
            setState({ data, matching: false, error: MATCH_NOT_STARTED });
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        // Only a comparison on screen schedules polls. A transient failure keeps
        // it there and polls again; the next answer clears the note. Any other
        // failure keeps it there too, but stops polling.
        const shown = current;
        if (shown && isTransientFailure(error)) {
          setState((previous) => ({ ...previous, data: shown, refreshFailed: true }));
          schedulePoll();
          return;
        }
        setState({
          data: shown,
          matching: false,
          error: shown
            ? "Couldn’t refresh this comparison. Refresh the page to try again."
            : "Couldn’t load this comparison. Refresh the page to try again.",
        });
      }
    }

    retry.current = () => {
      if (!current || current.blocked || current.match.errorCode === "TOO_LARGE") return;
      // A pair with no match yet is retryable once its automatic POST failed.
      const { retryable, status, inProgress, reauditRunning } = current.match;
      if (!retryable && (status !== "NONE" || inProgress || reauditRunning)) return;
      const attempt = attemptFor(current);
      if (!attempt.request) void submitMatch(current, attempt, false);
    };
    void loadComparison();

    return () => {
      retry.current = null;
      controller.abort();
      clearTimeout(poll);
    };
  }, [attempts, compareUrl, liveId, olderId, onLiveReplaced]);

  return (
    <>
      {state.error && <ComparisonError message={state.error} />}
      {state.refreshFailed && (
        <p role="status" className="text-sm text-muted-foreground">
          Couldn’t refresh this comparison. Trying again…
        </p>
      )}
      {state.data?.match.reauditRunning && (
        <p role="status" className="text-sm text-muted-foreground">
          A re-audit is running in this project. New matching waits until it finishes.
        </p>
      )}
      {/* The rail stays after an error, so the user can pick another older result. */}
      <DomainCompareView
        history={history}
        data={state.data}
        selectedOlderId={olderId}
        onSelectOlder={onSelectOlder}
        onRetry={() => retry.current?.()}
        retrying={state.matching}
        stalled={Boolean(state.error)}
      />
    </>
  );
}

function ComparisonError({ message }: { message: string }) {
  return <p role="alert" className="rounded-[12px] border border-border bg-card p-6 text-sm">{message}</p>;
}
