export const WATCHDOG_SCAN_INTERVAL_MS = 5 * 60 * 1000;
export const WATCHDOG_STALE_MS = 60 * 60 * 1000;
// PREPARING_* phases (clone / index / prompt-gen) are bounded and heartbeated,
// so a shorter stale window recovers a wedged prep step faster than the
// 60-min window used for the long-running audit/refine phases.
export const WATCHDOG_PREPARING_STALE_MS = 10 * 60 * 1000;
// Wall-clock deadline of a filesystem project's working copy. The copy
// runs in PREPARING_CLONE like the GitHub clone (9-min deadline in
// repo-manager.ts), so it must die before this window re-queues the run.
export const FS_WORKING_COPY_DEADLINE_MS = 9 * 60 * 1000;
// Indexing has a liveness heartbeat. Bound the whole step independently of
// the inner limits on the diff and the code-review-graph invocation.
export const CRG_DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const GRAPH_INDEX_STEP_DEADLINE_MS = 20 * 60_000;
// Snapshot TTL must span at least two scan ticks so a run can be compared
// against its prior sample before Redis expires the snapshot.
export const WATCHDOG_SNAPSHOT_TTL_SECONDS =
  (WATCHDOG_SCAN_INTERVAL_MS / 1000) * 3;
export const WATCHDOG_SCAN_LIMIT = 100;
export const WATCHDOG_MAX_RETRIES = 3;

// Per-domain audit call timeouts. These are the only place an LLM call
// can hang invisibly (sendQualityPrompt is already bounded at 120s/30s). At timeout
// the CLI stops its group before rejecting, the runner retries the error, and
// exhaustion writes a visible "# {domain} Audit Failed" placeholder.
//
// INVARIANT: AUDIT_DOMAIN_TIMEOUT_MS < WATCHDOG_STALE_MS — a wedged per-domain CLI
// call must die (and surface a retry/failure = real progress) before the watchdog's
// stale window would re-queue the run, so the two recovery paths never race.
// Raised 20 -> 45 min: large repos legitimately exceed 20 min per domain (a podify
// run lost 9/14 domains to this timeout while the domains that did land took 6-9
// min), so the cap was cutting off real work, not wedges. WATCHDOG_STALE_MS moved
// 30 -> 60 in the same step to keep the invariant intact.
export const AUDIT_DOMAIN_TIMEOUT_MS = 45 * 60 * 1000;
// The SDK engine runs turns in parallel with a 5-min per-turn timeout and honors an
// abort signal, so a wedged turn dies in minutes regardless. Its global cap is the
// outer backstop; kept at the stale window (not below it) because legitimate
// multi-turn SDK domains run longer than a single CLI call.
export const AUDIT_SDK_GLOBAL_TIMEOUT_MS = 60 * 60 * 1000;

// Retention sweep (shared harness). Runs once daily, off-peak;
// the per-table retention windows live in src/lib/retention/. This is the single
// repeating-job cadence all sweep branches ride on.
export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

