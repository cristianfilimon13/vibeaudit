"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import type { RunCoverage } from "@/lib/audit/coverage-message";
import { isActiveStatus, isTerminalStatus } from "@/lib/audit/run-statuses";
import { isAuditOnePhase, type AuditOneProgress } from "@/lib/audit/audit-one-phases";
import type { AuditRunStatus } from "@/generated/prisma";

/**
 * "not-audited": the run ended and left no result for a domain it planned.
 * "empty": the run never planned the domain.
 */
export type DomainPhase = "running" | "results" | "not-audited" | "empty" | "failed";

/** The outcome of a domain that has no grade, as the run's coverage lists it. */
export type NotEvaluatedOutcome = RunCoverage["notEvaluated"][number]["outcome"];

export interface UseDomainAuditPhaseArgs {
  projectId: string | null | undefined;
  /**
   * The run the page shows. A re-audit, running or failed, counts only when it
   * re-scores this run. Unknown (null) accepts any run.
   */
  runId?: string | null;
  /** The current domain enum value (e.g. "SECURITY"). */
  domain: string;
  /** `run.status` from the loaded run, or null/undefined before it's fetched. */
  runStatus: string | null | undefined;
  /** Whether an `AuditResult` for this domain currently exists. */
  hasResult: boolean;
  /**
   * The domain's entry in `run.coverage.notEvaluated`. Null when the domain was
   * evaluated or is not in the run.
   */
  notEvaluated?: NotEvaluatedOutcome | null;
  /** Full refresh — re-fetch run + findings (a finished audit's data changed). */
  onComplete: () => void;
  /**
   * Lightweight refresh used on intermediate polling ticks to detect progress —
   * typically just the run (no findings). Defaults to `onComplete`.
   */
  onPoll?: () => void;
  /** Poll cadence in ms. */
  pollMs?: number;
}

/** A single-domain re-audit of this run and domain that failed. */
export interface ReauditFailure {
  error: string;
  /** Epoch ms of the re-audit's start, or null when the marker has none. */
  startedAt: number | null;
  /** Epoch ms of the failure, or null when the marker has none. */
  failedAt: number | null;
}

export interface DomainAuditPhaseState {
  phase: DomainPhase;
  /** The broken poll's error, else the failed re-audit's error. */
  error: string | null;
  /**
   * The failed re-audit, until the user dismisses it or starts a new one. With
   * a result on screen the phase stays "results": the previous result is still
   * valid, and the page shows the failure beside it.
   */
  reauditFailure: ReauditFailure | null;
  /**
   * Why the domain has no grade, or null when it has one, when an audit of it
   * runs, and when it still waits for its audit: a domain without a result
   * counts as not audited only once the run ended.
   */
  notAudited: NotEvaluatedOutcome | null;
  /**
   * The single-domain re-audit's timer anchors and current phase, while it
   * runs. Null otherwise: a run-all audit has no audit-one lock to read.
   */
  progress: AuditOneProgress | null;
  /** Clear a captured failure and restart polling (used by the retry CTA). */
  retry: () => void;
  /** Remove the failed re-audit on the server, then here. Toasts on failure. */
  dismissFailure: () => Promise<void>;
}

interface AuditOneResponse {
  status?: string;
  domain?: string;
  error?: string;
  /** The run the re-audit re-scores. */
  runId?: string | null;
  /** The lock's acquire time: one value per re-audit. */
  startedAt?: number;
  /** Epoch ms of a failed re-audit's failure. */
  failedAt?: number | null;
  elapsed?: number;
  phase?: string | null;
  phaseElapsed?: number | null;
}

const DEFAULT_POLL_MS = 3_000;

function isRunActive(status: string | null | undefined): boolean {
  return status ? isActiveStatus(status as AuditRunStatus) : false;
}

function isRunEnded(status: string | null | undefined): boolean {
  return status ? isTerminalStatus(status as AuditRunStatus) : false;
}

function epochMsOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function secondsToMs(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value * 1000 : 0;
}

/**
 * The next progress for one audit-one poll. The anchors sit on the client
 * clock. The run anchor is set once per re-audit and the phase anchor once per
 * phase: the server rounds `elapsed` to the second, so re-anchoring on every
 * poll would make the 1 s timer skip or repeat a second.
 */
function nextProgress(
  current: AuditOneProgress | null,
  data: AuditOneResponse,
  now: number
): AuditOneProgress {
  const phase = isAuditOnePhase(data.phase) ? data.phase : null;
  const startedAtMs = current?.startedAtMs ?? now - secondsToMs(data.elapsed);
  if (current && current.phase === phase) return current;
  return {
    startedAtMs,
    phase,
    phaseStartedAtMs: phase ? now - secondsToMs(data.phaseElapsed) : null,
  };
}

/**
 * Derives the domain page's display phase from the authoritative signals and
 * owns the single audit-one poll loop.
 *
 * Why a hook: the page used to detect "this domain is auditing" only
 * from local `reauditing` state, which is lost on reload — so navigating into /
 * reloading a domain mid-audit fell through to `!result` → a black screen. Here
 * we re-discover "running" from the server every mount:
 *
 * - **audit-one** (`GET /api/projects/[id]/audit-one`) is the source of truth for
 *   a single-domain re-audit (`run.status` stays COMPLETED there, so it can't be
 *   used). A `failed` report stays until the user dismisses it or a new
 *   re-audit replaces it. The hook takes it only for this run and domain, and
 *   holds it in `reauditFailure`.
 * - **run-all** is detected via `isActiveStatus(runStatus) && !hasResult`.
 *
 * Polling stops once the domain settles (results / not-audited / empty / failed)
 * and restarts on `retry()` or remount.
 */
export function useDomainAuditPhase({
  projectId,
  runId,
  domain,
  runStatus,
  hasResult,
  notEvaluated = null,
  onComplete,
  onPoll,
  pollMs = DEFAULT_POLL_MS,
}: UseDomainAuditPhaseArgs): DomainAuditPhaseState {
  const [auditing, setAuditing] = useState(false);
  const [polled, setPolled] = useState(false);
  const [awaitingResult, setAwaitingResult] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [reauditFailure, setReauditFailure] = useState<ReauditFailure | null>(null);
  const [progress, setProgress] = useState<AuditOneProgress | null>(null);
  const [nonce, setNonce] = useState(0);

  // Latest values read inside the poll loop without restarting it on every change.
  const onCompleteRef = useRef(onComplete);
  const onPollRef = useRef(onPoll ?? onComplete);
  const runStatusRef = useRef(runStatus);
  const runIdRef = useRef(runId);
  const hasResultRef = useRef(hasResult);
  const awaitingResultRef = useRef(awaitingResult);
  useEffect(() => {
    onCompleteRef.current = onComplete;
    onPollRef.current = onPoll ?? onComplete;
    runStatusRef.current = runStatus;
    runIdRef.current = runId;
    hasResultRef.current = hasResult;
    awaitingResultRef.current = awaitingResult;
  });

  const outcome = notEvaluated === "MISSING" && !isRunEnded(runStatus) ? null : notEvaluated;

  const phase = useMemo<DomainPhase>(() => {
    if (pollError) return "failed";
    if (auditing) return "running"; // before hasResult so re-audit hides stale data
    // A failed re-audit with a result on screen stays "results": the page
    // shows the previous result and the failure beside it.
    if (reauditFailure && !hasResult) return "failed";
    if (isRunActive(runStatus) && !hasResult) return "running";
    if (hasResult) return "results"; // a fresh result short-circuits awaitingResult
    if (awaitingResult) return "running"; // success seen, waiting for the result to land
    if (!polled) return "running"; // optimistic until the first poll resolves
    return outcome === "MISSING" ? "not-audited" : "empty";
  }, [pollError, reauditFailure, auditing, runStatus, hasResult, awaitingResult, polled, outcome]);

  const retry = useCallback(() => {
    setPollError(null);
    setReauditFailure(null);
    setAwaitingResult(false);
    setPolled(false);
    setProgress(null);
    // Optimistically show "running" right away (retry only fires after a
    // successful re-audit POST, so the lock is already "auditing"). Without this,
    // a stale result would flash "results" for one tick before the first poll.
    setAuditing(true);
    setNonce((n) => n + 1);
  }, []);

  const dismissFailure = useCallback(async () => {
    const shown = reauditFailure;
    if (!projectId || !shown) return;
    let dismissed: boolean;
    try {
      // Name the shown failure: another tab can replace it with a newer one,
      // and the server must keep that one.
      const res = await fetch(`/api/projects/${projectId}/audit-one/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startedAt: shown.startedAt }),
      });
      if (!res.ok) throw new Error(`dismiss failed (${res.status})`);
      const data = (await res.json()) as { dismissed?: unknown };
      dismissed = data.dismissed === true;
    } catch {
      // The failure stays on screen, so the user can try again.
      toast.error("Couldn't dismiss the failed re-audit. Try again.");
      return;
    }
    // Drop only the failure that was dismissed: a retry can replace it meanwhile.
    setReauditFailure((current) => (current === shown ? null : current));
    // Not dismissed: the server holds something else now (a newer failure, a
    // running re-audit, or nothing). Poll once to show it.
    if (!dismissed) setNonce((n) => n + 1);
  }, [projectId, reauditFailure]);

  useEffect(() => {
    if (!projectId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wasAuditing = false;
    let pollingForResult = false;
    let currentProgress: AuditOneProgress | null = null;
    let currentLockStartedAt: number | null = null;

    const schedule = (delay: number) => {
      timer = setTimeout(() => void tick(), delay);
    };

    const tick = async () => {
      let data: AuditOneResponse | null = null;
      try {
        const res = await fetch(`/api/projects/${projectId}/audit-one`);
        if (!res.ok) {
          throw new Error(`audit-one poll failed (${res.status})`);
        }
        data = (await res.json()) as AuditOneResponse;
      } catch {
        if (cancelled) return;
        // Surface the broken poll instead of silently looping on stale data:
        // toast + capture into `error` so the component shows a recovery CTA.
        // `retry()` clears the error and restarts the loop.
        toast.error("Couldn't refresh audit status — tap retry to try again.");
        setPollError("Lost connection while checking audit status.");
        return;
      }
      if (cancelled) return;

      const status = data?.status;
      // Another run's re-audit is not this page's business. A re-audit without a
      // run (the launch named none) counts.
      const reauditRunId = typeof data?.runId === "string" ? data.runId : null;
      const isOurs =
        data?.domain === domain &&
        (!reauditRunId || !runIdRef.current || reauditRunId === runIdRef.current);
      const auditingOurs = status === "auditing" && isOurs;
      const failedOurs = status === "failed" && isOurs;
      // Snapshot BEFORE the success branch resets it — `awaitingResultRef` is
      // still stale this tick (synced on the next render), so we can't rely on it
      // to decide whether to keep polling right after a success.
      const wasAuditingBefore = wasAuditing;

      setPolled(true);

      // A new lock is a new re-audit: another tab can start one between two
      // polls, so this page never sees idle. Its anchors start over.
      const lockStartedAt =
        auditingOurs && typeof data?.startedAt === "number" ? data.startedAt : null;
      const sameLockProgress =
        lockStartedAt === currentLockStartedAt ? currentProgress : null;
      currentLockStartedAt = lockStartedAt;
      const progressNow =
        auditingOurs && data ? nextProgress(sameLockProgress, data, Date.now()) : null;
      if (progressNow !== currentProgress) {
        currentProgress = progressNow;
        setProgress(progressNow);
      }

      if (failedOurs) {
        wasAuditing = false;
        setAuditing(false);
        setAwaitingResult(false);
        setReauditFailure({
          error: typeof data?.error === "string" ? data.error : "Audit failed.",
          startedAt: epochMsOrNull(data?.startedAt),
          failedAt: epochMsOrNull(data?.failedAt),
        });
        // The re-audit can save its result and then fail in a later step. The
        // page may hold the result from before it, even when no poll saw the
        // re-audit run (a retry that failed before its first poll, or another
        // tab's re-audit). Reload once on every captured failure.
        onCompleteRef.current();
        return; // stop polling — the failure is now held locally
      }

      if (auditingOurs) {
        wasAuditing = true;
        setAuditing(true);
      } else {
        setAuditing(false);
        if (wasAuditing) {
          // auditing -> idle: the single-domain audit just finished. Always do a
          // full refresh once — covers the in-page re-audit case where the stale
          // result is still present (hasResult stays true, so no false→true edge
          // would otherwise trigger a reload).
          wasAuditing = false;
          setAwaitingResult(true);
          onCompleteRef.current();
        }
      }

      // Still waiting for the fresh result to land: an active full run with no
      // result for this domain (run-all), or a single-audit success whose result
      // hasn't shown up yet (normally committed before audit-one reports idle, but
      // it can lag on a crash / lock TTL-expiry).
      const runAllRunning = isRunActive(runStatusRef.current) && !hasResultRef.current;
      const lateResultPending = awaitingResultRef.current && !hasResultRef.current;
      const waitingForResult = runAllRunning || lateResultPending;

      if (waitingForResult) {
        pollingForResult = true;
        onPollRef.current(); // lightweight: poll for the result (no findings churn)
      } else if (pollingForResult && hasResultRef.current) {
        // The result we were polling for just landed → load its findings once.
        pollingForResult = false;
        onCompleteRef.current();
      }

      const keepPolling =
        auditingOurs ||
        waitingForResult ||
        (wasAuditingBefore && !hasResultRef.current); // success tick, result not in yet
      if (keepPolling) schedule(pollMs);
    };

    schedule(0);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [projectId, domain, pollMs, nonce]);

  return {
    phase,
    error: pollError ?? reauditFailure?.error ?? null,
    reauditFailure,
    notAudited: phase === "running" ? null : outcome,
    progress: phase === "running" ? progress : null,
    retry,
    dismissFailure,
  };
}
