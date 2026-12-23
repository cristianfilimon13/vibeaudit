import { describe, it, expect } from "vitest";
import {
  CircuitBreaker,
  CircuitOpenError,
} from "@/lib/audit/circuit-breaker";

describe("CircuitBreaker", () => {
  function makeClock(start = 0) {
    let t = start;
    return {
      now: () => t,
      advance: (ms: number) => {
        t += ms;
      },
    };
  }

  it("stays closed and passes calls below the failure threshold", () => {
    const cb = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 1000 });
    for (let i = 0; i < 4; i++) cb.recordFailure(true);
    expect(cb.getState()).toBe("closed");
    expect(() => cb.assertCanProceed()).not.toThrow();
  });

  it("opens after N consecutive retryable failures and fast-fails", () => {
    const cb = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 1000 });
    for (let i = 0; i < 5; i++) cb.recordFailure(true);
    expect(cb.getState()).toBe("open");
    expect(() => cb.assertCanProceed()).toThrow(CircuitOpenError);
  });

  it("ignores non-retryable failures (auth/bad-request) toward opening", () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
    for (let i = 0; i < 10; i++) cb.recordFailure(false);
    expect(cb.getState()).toBe("closed");
  });

  it("half-opens after the cooldown and allows exactly one probe", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 1000,
      now: clock.now,
    });
    for (let i = 0; i < 3; i++) cb.recordFailure(true);
    expect(cb.getState()).toBe("open");

    clock.advance(1000);
    expect(cb.getState()).toBe("half-open");
    // First probe is allowed…
    expect(() => cb.assertCanProceed()).not.toThrow();
    // …a concurrent second probe is rejected while the first is in flight.
    expect(() => cb.assertCanProceed()).toThrow(CircuitOpenError);
  });

  it("resets to closed on a successful probe", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 1000,
      now: clock.now,
    });
    for (let i = 0; i < 3; i++) cb.recordFailure(true);
    clock.advance(1000);
    cb.assertCanProceed(); // probe
    cb.recordSuccess();
    expect(cb.getState()).toBe("closed");
    expect(() => cb.assertCanProceed()).not.toThrow();
  });

  it("re-opens (new cooldown) when the probe fails", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 1000,
      now: clock.now,
    });
    for (let i = 0; i < 3; i++) cb.recordFailure(true);
    clock.advance(1000);
    cb.assertCanProceed(); // probe
    cb.recordFailure(true); // probe fails
    expect(cb.getState()).toBe("open");
    expect(() => cb.assertCanProceed()).toThrow(CircuitOpenError);
  });
});
