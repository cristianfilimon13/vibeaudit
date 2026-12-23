import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDomainAuditPhase } from "@/hooks/use-domain-audit-phase";

type Json = Record<string, unknown>;

/** Advance fake timers inside act() so the hook's async state updates flush. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Mock global.fetch to return a sequence of audit-one JSON bodies (last one repeats). */
function mockAuditOne(sequence: Json[]) {
  let i = 0;
  const fn = vi.fn(async () => {
    const body = sequence[Math.min(i, sequence.length - 1)];
    i += 1;
    return { ok: true, json: async () => body } as unknown as Response;
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

const base = {
  projectId: "p1",
  runId: "run-1",
  domain: "SECURITY",
  runStatus: "COMPLETED" as string | null,
  hasResult: false,
  onComplete: () => {},
  pollMs: 1000,
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useDomainAuditPhase", () => {
  it("reports running when audit-one is auditing this domain (cold-load, no result)", async () => {
    mockAuditOne([{ status: "auditing", domain: "SECURITY" }]);
    const { result } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);
    expect(result.current.phase).toBe("running");
  });

  it("reports running for the run-all case (active run, no result) without audit-one", async () => {
    mockAuditOne([{ status: "idle" }]);
    const { result } = renderHook(() =>
      useDomainAuditPhase({ ...base, runStatus: "RUNNING" })
    );

    await advance(0);
    expect(result.current.phase).toBe("running");
  });

  it("ignores audit-one running on a different domain → empty", async () => {
    mockAuditOne([{ status: "auditing", domain: "PERFORMANCE" }]);
    const { result } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);
    expect(result.current.phase).toBe("empty");
  });

  describe("a domain without a grade", () => {
    it.each(["COMPLETED", "FAILED", "CANCELED"])(
      "is not audited when a %s run left no result for it",
      async (runStatus) => {
        mockAuditOne([{ status: "idle" }]);
        const { result } = renderHook(() =>
          useDomainAuditPhase({ ...base, runStatus, notEvaluated: "MISSING" })
        );

        await advance(0);
        expect(result.current.phase).toBe("not-audited");
        expect(result.current.notAudited).toBe("MISSING");
      }
    );

    it("waits for its audit while the run is active", async () => {
      mockAuditOne([{ status: "idle" }]);
      const { result } = renderHook(() =>
        useDomainAuditPhase({ ...base, runStatus: "RUNNING", notEvaluated: "MISSING" })
      );

      await advance(0);
      expect(result.current.phase).toBe("running");
      expect(result.current.notAudited).toBeNull();
    });

    it("does not count as not audited while the run waits for approval", async () => {
      mockAuditOne([{ status: "idle" }]);
      const { result } = renderHook(() =>
        useDomainAuditPhase({
          ...base,
          runStatus: "AWAITING_CHECKLIST_APPROVAL",
          notEvaluated: "MISSING",
        })
      );

      await advance(0);
      expect(result.current.phase).toBe("empty");
      expect(result.current.notAudited).toBeNull();
    });

    it("stays empty when the domain is not in the run", async () => {
      mockAuditOne([{ status: "idle" }]);
      const { result } = renderHook(() => useDomainAuditPhase({ ...base, notEvaluated: null }));

      await advance(0);
      expect(result.current.phase).toBe("empty");
      expect(result.current.notAudited).toBeNull();
    });

    it("keeps the results of a failed domain and says that it was not audited", async () => {
      mockAuditOne([{ status: "idle" }]);
      const { result } = renderHook(() =>
        useDomainAuditPhase({ ...base, hasResult: true, notEvaluated: "FAILED" })
      );

      await advance(0);
      expect(result.current.phase).toBe("results");
      expect(result.current.notAudited).toBe("FAILED");
    });

    it("runs again after a retry, and is not audited only once that ends", async () => {
      mockAuditOne([
        { status: "idle" },
        { status: "auditing", domain: "SECURITY" },
        { status: "failed", domain: "SECURITY", runId: "run-1", error: "boom", startedAt: 1 },
      ]);
      const { result } = renderHook(() =>
        useDomainAuditPhase({ ...base, notEvaluated: "MISSING" })
      );
      await advance(0);
      expect(result.current.phase).toBe("not-audited");

      act(() => result.current.retry());
      expect(result.current.phase).toBe("running");
      expect(result.current.notAudited).toBeNull();

      await advance(0);
      await advance(1000);
      expect(result.current.phase).toBe("failed");
      expect(result.current.error).toBe("boom");
      expect(result.current.notAudited).toBe("MISSING");
    });
  });

  it("ignores the running re-audit of the same domain on another run", async () => {
    mockAuditOne([{ status: "auditing", domain: "SECURITY", runId: "run-9", startedAt: 1_000 }]);
    const { result } = renderHook(() => useDomainAuditPhase({ ...base, hasResult: true }));

    await advance(0);
    expect(result.current.phase).toBe("results");
    expect(result.current.progress).toBeNull();
  });

  it("shows the running re-audit of this run", async () => {
    mockAuditOne([{ status: "auditing", domain: "SECURITY", runId: "run-1", startedAt: 1_000 }]);
    const { result } = renderHook(() => useDomainAuditPhase({ ...base, hasResult: true }));

    await advance(0);
    expect(result.current.phase).toBe("running");
  });

  it("captures the failure on the first poll and retains it after the lock auto-clears", async () => {
    const fetchFn = mockAuditOne([
      { status: "failed", domain: "SECURITY", error: "Insufficient credits." },
      { status: "idle" }, // auto-clear on the next poll — must NOT be reached
    ]);
    const { result } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);
    expect(result.current.phase).toBe("failed");
    expect(result.current.error).toBe("Insufficient credits.");

    // Polling stopped → no further fetches, error stays.
    await advance(5000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(result.current.phase).toBe("failed");
  });

  // A failed re-audit leaves the previous result valid: the page keeps it on
  // screen and explains the failure next to it.
  describe("failed re-audit with a result on screen", () => {
    const failed = {
      status: "failed",
      domain: "SECURITY",
      runId: "run-1",
      error: "Autocompact is thrashing",
      startedAt: 1_000,
      failedAt: 5_000,
    };

    it("keeps the results and exposes the failure", async () => {
      mockAuditOne([failed]);
      const { result } = renderHook(() => useDomainAuditPhase({ ...base, hasResult: true }));

      await advance(0);
      expect(result.current.phase).toBe("results");
      expect(result.current.reauditFailure).toEqual({
        error: "Autocompact is thrashing",
        startedAt: 1_000,
        failedAt: 5_000,
      });
    });

    // A re-audit can save its result and then fail in a later step. The page
    // still shows the result it loaded before the re-audit, so it reloads.
    it("reloads the results when a re-audit it watched fails", async () => {
      mockAuditOne([{ status: "auditing", domain: "SECURITY", startedAt: 1_000 }, failed]);
      const onComplete = vi.fn();
      const { result } = renderHook(() =>
        useDomainAuditPhase({ ...base, hasResult: true, onComplete })
      );

      await advance(0);
      expect(result.current.phase).toBe("running");
      await advance(1000);

      expect(result.current.reauditFailure).not.toBeNull();
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    // The re-audit can save its result and fail before the first poll after
    // the retry answers (a suspended tab, a fast failure). The page never saw
    // it running, and still reloads.
    it("reloads the results when the first poll after a retry reports the failure", async () => {
      mockAuditOne([{ status: "idle" }, failed]);
      const onComplete = vi.fn();
      const { result } = renderHook(() =>
        useDomainAuditPhase({ ...base, hasResult: true, onComplete })
      );
      await advance(0);
      expect(result.current.phase).toBe("results");

      act(() => result.current.retry());
      await advance(0);

      expect(result.current.reauditFailure).not.toBeNull();
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    it("ignores the failed re-audit of another run", async () => {
      mockAuditOne([{ ...failed, runId: "run-0" }]);
      const { result } = renderHook(() => useDomainAuditPhase({ ...base, hasResult: true }));

      await advance(0);
      expect(result.current.phase).toBe("results");
      expect(result.current.reauditFailure).toBeNull();
    });

    /** audit-one GETs answer from `polls` (the last repeats); the dismiss answers `dismissed`. */
    function mockPollsAndDismiss(polls: Json[], dismissed: boolean) {
      let i = 0;
      const fn = vi.fn(async (input: string | URL, init?: { method?: string }) => {
        if (String(input).endsWith("/dismiss") && init?.method === "POST") {
          return { ok: true, json: async () => ({ dismissed }) } as unknown as Response;
        }
        const body = polls[Math.min(i, polls.length - 1)];
        i += 1;
        return { ok: true, json: async () => body } as unknown as Response;
      });
      global.fetch = fn as unknown as typeof fetch;
      return fn;
    }

    it("dismissFailure names the shown failure and drops it", async () => {
      const fetchFn = mockPollsAndDismiss([failed], true);
      const { result } = renderHook(() => useDomainAuditPhase({ ...base, hasResult: true }));
      await advance(0);

      await act(async () => {
        await result.current.dismissFailure();
      });

      expect(fetchFn).toHaveBeenCalledWith("/api/projects/p1/audit-one/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startedAt: 1_000 }),
      });
      expect(result.current.reauditFailure).toBeNull();
      expect(result.current.phase).toBe("results");
    });

    // Another tab can start a re-audit that fails again while this tab shows
    // the first failure. The server keeps the newer failure, and this tab shows it.
    it("shows the newer failure when the shown one was replaced", async () => {
      const newer = { ...failed, error: "Second failure", startedAt: 2_000, failedAt: 9_000 };
      mockPollsAndDismiss([failed, newer], false);
      const { result } = renderHook(() => useDomainAuditPhase({ ...base, hasResult: true }));
      await advance(0);

      await act(async () => {
        await result.current.dismissFailure();
      });
      await advance(0);

      expect(result.current.reauditFailure).toEqual({
        error: "Second failure",
        startedAt: 2_000,
        failedAt: 9_000,
      });
    });

    it("keeps the failure when the dismiss request fails", async () => {
      let calls = 0;
      global.fetch = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return { ok: true, json: async () => failed } as unknown as Response;
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      }) as unknown as typeof fetch;
      const { result } = renderHook(() => useDomainAuditPhase({ ...base, hasResult: true }));
      await advance(0);

      await act(async () => {
        await result.current.dismissFailure();
      });

      expect(result.current.reauditFailure).not.toBeNull();
    });
  });

  it("calls onComplete once on the auditing → idle transition", async () => {
    mockAuditOne([
      { status: "auditing", domain: "SECURITY" },
      { status: "idle" },
    ]);
    const onComplete = vi.fn();
    const { result, rerender } = renderHook(
      (props: typeof base) => useDomainAuditPhase(props),
      { initialProps: { ...base, onComplete } }
    );

    await advance(0); // tick 1: auditing
    expect(result.current.phase).toBe("running");

    await advance(1000); // tick 2: idle → success
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(result.current.phase).toBe("running"); // awaiting the fresh result

    // Page re-fetched and the new result landed.
    rerender({ ...base, onComplete, hasResult: true });
    expect(result.current.phase).toBe("results");
  });

  it("keeps polling + re-fetching after success until the result lands (TTL-expiry/late result)", async () => {
    // audit-one reports idle right after auditing, but the fresh result does NOT
    // appear yet (hasResult stays false). The hook must keep re-fetching, not
    // stop after a single onComplete — otherwise the page sticks on the spinner.
    mockAuditOne([
      { status: "auditing", domain: "SECURITY" },
      { status: "idle" },
    ]);
    const onComplete = vi.fn();
    const { result, rerender } = renderHook(
      (props: typeof base) => useDomainAuditPhase(props),
      { initialProps: { ...base, onComplete } }
    );

    await advance(0); // tick 1: auditing
    await advance(1000); // tick 2: idle → success, onComplete #1, keep polling
    await advance(1000); // tick 3: idle, still no result → re-fetch, keep polling
    expect(onComplete.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(result.current.phase).toBe("running"); // still awaiting the result

    // The result finally lands → flip to results and stop polling.
    rerender({ ...base, onComplete, hasResult: true });
    expect(result.current.phase).toBe("results");

    await advance(2000); // pending tick fires: result-landed → final load, then stops
    const callsAtSettle = onComplete.mock.calls.length;
    await advance(5000);
    expect(onComplete.mock.calls.length).toBe(callsAtSettle); // polling fully stopped
  });

  it("does a full refresh on success even when a stale result is still present (in-page re-audit)", async () => {
    // hasResult stays true (the page still holds the old result in state), so there
    // is no false→true edge — the success path MUST refresh unconditionally.
    mockAuditOne([
      { status: "auditing", domain: "SECURITY" },
      { status: "idle" },
    ]);
    const onComplete = vi.fn();
    const { result } = renderHook(() =>
      useDomainAuditPhase({ ...base, hasResult: true, onComplete })
    );

    await advance(0); // auditing — running even though a (stale) result exists
    expect(result.current.phase).toBe("running");

    await advance(1000); // idle → success → must refresh the stale data
    expect(onComplete).toHaveBeenCalled();
  });

  it("retry() flips to running immediately, with no stale-results flash", async () => {
    mockAuditOne([
      { status: "idle" },
      { status: "auditing", domain: "SECURITY" },
    ]);
    const { result } = renderHook(() =>
      useDomainAuditPhase({ ...base, hasResult: true })
    );

    await advance(0); // idle + stale result → results
    expect(result.current.phase).toBe("results");

    act(() => result.current.retry());
    // Synchronously running — no "results" flash before the first poll resolves.
    expect(result.current.phase).toBe("running");
  });

  it("uses onPoll (not onComplete) for intermediate run-all polling ticks", async () => {
    mockAuditOne([{ status: "idle" }]);
    const onComplete = vi.fn();
    const onPoll = vi.fn();
    renderHook(() =>
      useDomainAuditPhase({
        ...base,
        runStatus: "RUNNING",
        hasResult: false,
        onComplete,
        onPoll,
      })
    );

    await advance(0);
    await advance(1000);
    expect(onPoll).toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled(); // findings load only once the result lands
  });

  it("stops polling on unmount (no leaked interval)", async () => {
    const fetchFn = mockAuditOne([{ status: "auditing", domain: "SECURITY" }]);
    const { unmount } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    unmount();
    await advance(5000);
    expect(fetchFn).toHaveBeenCalledTimes(1); // no further polls after unmount
  });
});

// The domain page renders the re-audit's timer and steps from this progress.
// The anchors sit on the client clock, so the 1 s timer never reads the
// server's clock.
describe("useDomainAuditPhase — re-audit progress", () => {
  const auditing = (over: Json = {}) => ({
    status: "auditing",
    domain: "SECURITY",
    startedAt: 1_000,
    elapsed: 30,
    phase: "auditing",
    phaseElapsed: 10,
    ...over,
  });

  it("anchors the run and the phase on the client clock", async () => {
    vi.setSystemTime(100_000);
    mockAuditOne([auditing()]);
    const { result } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);

    expect(result.current.progress).toEqual({
      startedAtMs: 70_000,
      phase: "auditing",
      phaseStartedAtMs: 90_000,
    });
  });

  it("keeps the anchors across polls and moves the phase anchor on a new phase", async () => {
    vi.setSystemTime(100_000);
    mockAuditOne([
      auditing(),
      // One second later, but the server rounded: the anchors must not move.
      auditing({ elapsed: 32, phaseElapsed: 12 }),
      auditing({ elapsed: 32, phase: "checking", phaseElapsed: 0 }),
      auditing({ elapsed: 33, phase: "matching", phaseElapsed: 0 }),
    ]);
    const { result } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);
    await advance(1000);
    expect(result.current.progress).toEqual({
      startedAtMs: 70_000,
      phase: "auditing",
      phaseStartedAtMs: 90_000,
    });

    await advance(1000);
    expect(result.current.progress).toEqual({
      startedAtMs: 70_000,
      phase: "checking",
      phaseStartedAtMs: 102_000,
    });

    await advance(1000);
    expect(result.current.progress).toEqual({
      startedAtMs: 70_000,
      phase: "matching",
      phaseStartedAtMs: 103_000,
    });
  });

  // Another tab can start the next re-audit of this domain between two polls.
  // The page never sees idle, so the new lock's start time is the only sign.
  it("re-anchors when a new re-audit took the lock between two polls", async () => {
    vi.setSystemTime(100_000);
    mockAuditOne([
      auditing(),
      auditing({ startedAt: 2_000, elapsed: 1, phase: "auditing", phaseElapsed: 0 }),
    ]);
    const { result } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);
    await advance(1000);

    expect(result.current.progress).toEqual({
      startedAtMs: 100_000,
      phase: "auditing",
      phaseStartedAtMs: 101_000,
    });
  });

  it("has no phase while the job waits in the queue", async () => {
    vi.setSystemTime(100_000);
    mockAuditOne([auditing({ elapsed: 5, phase: null, phaseElapsed: null })]);
    const { result } = renderHook(() => useDomainAuditPhase(base));

    await advance(0);

    expect(result.current.progress).toEqual({
      startedAtMs: 95_000,
      phase: null,
      phaseStartedAtMs: null,
    });
  });

  it("drops the progress when the re-audit ends", async () => {
    mockAuditOne([auditing(), { status: "idle" }]);
    const { result } = renderHook(() =>
      useDomainAuditPhase({ ...base, hasResult: true })
    );

    await advance(0);
    expect(result.current.progress).not.toBeNull();

    await advance(1000);
    expect(result.current.progress).toBeNull();
  });

  it("has no progress for a run-all audit", async () => {
    mockAuditOne([{ status: "idle" }]);
    const { result } = renderHook(() =>
      useDomainAuditPhase({ ...base, runStatus: "RUNNING" })
    );

    await advance(0);

    expect(result.current.phase).toBe("running");
    expect(result.current.progress).toBeNull();
  });
});
