"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Read the `Retry-After` header (seconds) from a 429 response. Falls back to 60s
 * when the header is missing or unparseable so the UI always shows a sane
 * countdown.
 */
export function parseRetryAfterSeconds(res: Response): number {
  const header = res.headers.get("Retry-After");
  const seconds = header ? parseInt(header, 10) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 60;
}

/** "Too many attempts" message with the remaining seconds. */
export function tooManyAttemptsMessage(seconds: number): string {
  return `Too many attempts. Try again in ${seconds}s.`;
}

/**
 * Drives a one-second-tick countdown for rate-limited (429) actions. Call
 * `start(seconds)` with the value from `Retry-After`; `coolingDown` is true and
 * `secondsLeft` ticks down until it reaches zero, at which point the action can
 * be re-enabled.
 */
export function useRetryAfter() {
  const [secondsLeft, setSecondsLeft] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const start = useCallback(
    (seconds: number) => {
      clear();
      setSecondsLeft(seconds);
      timerRef.current = setInterval(() => {
        setSecondsLeft((prev) => {
          if (prev <= 1) {
            clear();
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    },
    [clear]
  );

  useEffect(() => clear, [clear]);

  return { secondsLeft, coolingDown: secondsLeft > 0, start };
}
