import { describe, expect, it } from "vitest";

import {
  AUDIT_DOMAIN_TIMEOUT_MS,
  AUDIT_SDK_GLOBAL_TIMEOUT_MS,
  WATCHDOG_STALE_MS,
} from "@/lib/watchdog-constants";

// The per-domain audit timeout is the primary detector of a wedged LLM
// call. It MUST fire before the watchdog's stale window would re-queue the run, so a
// zombie call dies (surfacing a retry/failure = real progress) instead of racing the
// watchdog. The SDK's global cap may sit at the window (it has a 5-min per-turn
// timeout + abort signal as inner backstops) but must never exceed it.
describe("audit timeout invariants", () => {
  it("a wedged per-domain CLI call dies before the watchdog re-queues (strict <)", () => {
    expect(AUDIT_DOMAIN_TIMEOUT_MS).toBeLessThan(WATCHDOG_STALE_MS);
  });

  it("the SDK global cap never exceeds the watchdog stale window", () => {
    expect(AUDIT_SDK_GLOBAL_TIMEOUT_MS).toBeLessThanOrEqual(WATCHDOG_STALE_MS);
  });

  it("calibrated against the empirical 12-min worst-case real domain duration (~1.6x headroom)", () => {
    const worstCaseRealDurationMs = 12.2 * 60 * 1000;
    expect(AUDIT_DOMAIN_TIMEOUT_MS).toBeGreaterThan(worstCaseRealDurationMs);
  });
});
