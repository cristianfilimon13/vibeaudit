import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseRetryAfterSeconds,
  tooManyAttemptsMessage,
  useRetryAfter,
} from "@/hooks/use-retry-after";

describe("parseRetryAfterSeconds", () => {
  it("reads the Retry-After header in seconds", () => {
    const res = new Response(null, { headers: { "Retry-After": "42" } });
    expect(parseRetryAfterSeconds(res)).toBe(42);
  });

  it("falls back to 60 when the header is missing or invalid", () => {
    expect(parseRetryAfterSeconds(new Response(null))).toBe(60);
    expect(
      parseRetryAfterSeconds(new Response(null, { headers: { "Retry-After": "abc" } }))
    ).toBe(60);
  });
});

describe("tooManyAttemptsMessage", () => {
  it("formats the countdown message", () => {
    expect(tooManyAttemptsMessage(30)).toBe("Too many attempts. Try again in 30s.");
  });
});

describe("useRetryAfter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts down and clears the cooldown when it reaches zero", () => {
    const { result } = renderHook(() => useRetryAfter());

    expect(result.current.coolingDown).toBe(false);

    act(() => result.current.start(3));
    expect(result.current.coolingDown).toBe(true);
    expect(result.current.secondsLeft).toBe(3);

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.secondsLeft).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.secondsLeft).toBe(0);
    expect(result.current.coolingDown).toBe(false);
  });
});
