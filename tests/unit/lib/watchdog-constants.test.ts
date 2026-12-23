import { describe, expect, it } from "vitest";
import {
  AUDIT_DOMAIN_TIMEOUT_MS,
  AUDIT_SDK_GLOBAL_TIMEOUT_MS,
  FS_WORKING_COPY_DEADLINE_MS,
  GRAPH_INDEX_STEP_DEADLINE_MS,
  CRG_DEFAULT_TIMEOUT_MS,
  WATCHDOG_PREPARING_STALE_MS,
  WATCHDOG_SCAN_INTERVAL_MS,
  WATCHDOG_SNAPSHOT_TTL_SECONDS,
  WATCHDOG_STALE_MS,
} from "@/lib/watchdog-constants";

// These assert the relationships the comments in watchdog-constants.ts declare.
// They are cheap, but they are the only thing standing between a one-token edit
// ("bump the timeout to 45") and two recovery paths racing each other in prod.
describe("watchdog constant invariants", () => {
  it("leaves room for the rest of the index step after the graph process timeout", () => {
    expect(CRG_DEFAULT_TIMEOUT_MS).toBe(10 * 60_000);
    expect(GRAPH_INDEX_STEP_DEADLINE_MS).toBe(20 * 60_000);
    expect(CRG_DEFAULT_TIMEOUT_MS).toBeLessThan(GRAPH_INDEX_STEP_DEADLINE_MS);
  });

  it("kills a wedged per-domain CLI call before the watchdog re-queues the run", () => {
    // If this inverts, the watchdog re-queues a run whose CLI call is still
    // legitimately working: duplicate domains, retryCount burn, then a bogus
    // "max retries exceeded" FAILED on a run that was never actually stuck.
    expect(AUDIT_DOMAIN_TIMEOUT_MS).toBeLessThan(WATCHDOG_STALE_MS);
  });

  it("gives the SDK engine at least the room a single CLI domain call gets", () => {
    // The SDK runs turns in parallel and legitimately outlives one CLI call, so
    // its global backstop must never be the tighter of the two.
    expect(AUDIT_SDK_GLOBAL_TIMEOUT_MS).toBeGreaterThanOrEqual(
      AUDIT_DOMAIN_TIMEOUT_MS
    );
  });

  it("stops a wedged filesystem copy before the watchdog re-queues its PREPARING_CLONE run", () => {
    expect(FS_WORKING_COPY_DEADLINE_MS).toBeLessThan(WATCHDOG_PREPARING_STALE_MS);
  });

  it("recovers a wedged PREPARING_* phase faster than a wedged audit phase", () => {
    expect(WATCHDOG_PREPARING_STALE_MS).toBeLessThan(WATCHDOG_STALE_MS);
  });

  it("keeps a snapshot alive across at least two scan ticks", () => {
    // The scan compares a run against its prior sample; if the snapshot expires
    // between ticks there is nothing to compare against and staleness is never
    // confirmed.
    expect(WATCHDOG_SNAPSHOT_TTL_SECONDS * 1000).toBeGreaterThanOrEqual(
      WATCHDOG_SCAN_INTERVAL_MS * 2
    );
  });

  it("scans often enough to notice a stale run well inside its window", () => {
    expect(WATCHDOG_SCAN_INTERVAL_MS).toBeLessThan(WATCHDOG_PREPARING_STALE_MS);
  });
});
