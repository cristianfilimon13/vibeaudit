/**
 * Per-process, in-memory circuit breaker for the Anthropic API client.
 *
 * During a sustained Anthropic outage, every domain in every audit would
 * otherwise fire its own HTTP call and wait out the full timeout against a
 * downed API. The breaker fast-fails those calls with a `CircuitOpenError`
 * after a run of consecutive *retryable* failures, then probes once after a
 * cooldown to see if the API has recovered.
 *
 * Scope is deliberately per-process (no Redis round-trip / new failure mode);
 * revisit a shared breaker only if multi-worker thundering-herd is observed.
 * CLI engines never go through this — they have no SDK call to break.
 */

export class CircuitOpenError extends Error {
  constructor(message = "Anthropic circuit breaker is open") {
    super(message);
    this.name = "CircuitOpenError";
  }
}

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitBreakerOptions {
  /** Open after this many consecutive retryable failures. */
  failureThreshold?: number;
  /** How long to stay open before allowing a half-open probe. */
  cooldownMs?: number;
  /** Injectable clock for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 60_000;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export class CircuitBreaker {
  private failureCount = 0;
  private lastFailureAt = 0;
  private state: CircuitState = "closed";
  private probeInFlight = false;

  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options?: CircuitBreakerOptions) {
    this.failureThreshold =
      options?.failureThreshold ??
      envInt("CIRCUIT_BREAKER_FAILURE_THRESHOLD", DEFAULT_FAILURE_THRESHOLD);
    this.cooldownMs =
      options?.cooldownMs ??
      envInt("CIRCUIT_BREAKER_COOLDOWN_MS", DEFAULT_COOLDOWN_MS);
    this.now = options?.now ?? Date.now;
  }

  /** Current state, transitioning open → half-open once the cooldown elapses. */
  getState(): CircuitState {
    if (
      this.state === "open" &&
      this.now() - this.lastFailureAt >= this.cooldownMs
    ) {
      this.state = "half-open";
    }
    return this.state;
  }

  /**
   * Gate a call. Throws `CircuitOpenError` when the breaker is open, or when a
   * half-open probe is already in flight (only one probe is allowed at a time).
   */
  assertCanProceed(): void {
    const state = this.getState();
    if (state === "open") {
      throw new CircuitOpenError();
    }
    if (state === "half-open") {
      if (this.probeInFlight) {
        throw new CircuitOpenError();
      }
      this.probeInFlight = true;
    }
  }

  /** Record a successful call — closes the breaker and clears the failure run. */
  recordSuccess(): void {
    this.failureCount = 0;
    this.probeInFlight = false;
    this.state = "closed";
  }

  /**
   * Record a failed call. Only *retryable* failures (rate_limit / overloaded /
   * network / timeout) count toward opening — auth / bad-request failures are
   * the caller's problem, not an outage.
   */
  recordFailure(retryable: boolean): void {
    this.probeInFlight = false;
    if (!retryable) return;
    this.failureCount += 1;
    this.lastFailureAt = this.now();
    if (this.failureCount >= this.failureThreshold) {
      this.state = "open";
    }
  }

  /** Reset to a clean closed state (test helper / manual recovery). */
  reset(): void {
    this.failureCount = 0;
    this.lastFailureAt = 0;
    this.state = "closed";
    this.probeInFlight = false;
  }
}

/** Shared per-process breaker for the Anthropic API path (`sendPrompt`). */
export const anthropicCircuitBreaker = new CircuitBreaker();
